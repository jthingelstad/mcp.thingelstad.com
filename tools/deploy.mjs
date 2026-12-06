// Deploys mcp.thingelstad.com from this Mac as the cloud-engineer identity.
//
//   node tools/deploy.mjs plan    build, then show what each stack would change
//   node tools/deploy.mjs apply   build, upload, update both stacks, grant
//                                 CloudFront the endpoint, and smoke-test
//
// apply needs a clean tree: the revision is named by the commit. Set
// TURNSTILE_MODE=enforce (or off) to change the sign-in check; otherwise the
// stack keeps its value.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CloudFormationClient,
  CreateChangeSetCommand,
  DeleteChangeSetCommand,
  DescribeChangeSetCommand,
  DescribeStacksCommand,
  ExecuteChangeSetCommand,
  waitUntilChangeSetCreateComplete,
  waitUntilStackCreateComplete,
  waitUntilStackUpdateComplete
} from '@aws-sdk/client-cloudformation';
import {
  GetResourcePolicyCommand,
  GetWebFunctionEndpointCommand,
  LambdaWebClient,
  PutResourcePolicyCommand
} from '@aws-sdk/client-lambda-web';
import { HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { buildApp } from './build.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'infra/deployment.json'), 'utf8'));
const mode = process.argv[2];
if (!['plan', 'apply'].includes(mode)) {
  console.error('usage: node tools/deploy.mjs plan|apply');
  process.exit(2);
}

const settings = { region: config.region, maxAttempts: 5 };
const cfn = new CloudFormationClient(settings);
const s3 = new S3Client(settings);
// A policy write must never be retried blindly after an unknown answer.
const web = new LambdaWebClient({ region: config.region, maxAttempts: 1 });
const Tags = Object.entries(config.stackTags).map(([Key, Value]) => ({ Key, Value }));

function say(message) {
  console.log(`[deploy] ${message}`);
}

async function checkIdentity() {
  const identity = await new STSClient(settings).send(new GetCallerIdentityCommand({}));
  if (identity.Account !== config.account || !identity.Arn.includes(':assumed-role/ProjectsCloudEngineer/')) {
    throw new Error(`Deploy as the cloud-engineer role in ${config.account}, not ${identity.Arn}`);
  }
}

function git(...args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();
}

async function describe(StackName) {
  try {
    const { Stacks } = await cfn.send(new DescribeStacksCommand({ StackName }));
    return Stacks[0];
  } catch (error) {
    if (/does not exist/.test(error.message || '')) return null;
    throw error;
  }
}

const parameter = (stack, key) => stack?.Parameters?.find((p) => p.ParameterKey === key)?.ParameterValue ?? '';
const output = (stack, key) => stack?.Outputs?.find((o) => o.OutputKey === key)?.OutputValue ?? '';

function printChanges(StackName, Changes) {
  say(`${StackName}: ${Changes.length} change(s)`);
  for (const { ResourceChange: change } of Changes) {
    const replace = change.Replacement === 'True' ? ' (REPLACES)' : '';
    console.log(`  ${change.Action.padEnd(7)} ${change.LogicalResourceId} ${change.ResourceType}${replace}`);
  }
}

/** Makes a change set; returns null when there is nothing to change. */
async function changeSet(StackName, templateFile, Parameters, existing) {
  const ChangeSetName = `${mode}-${Date.now()}`;
  await cfn.send(
    new CreateChangeSetCommand({
      StackName,
      ChangeSetName,
      ChangeSetType: existing ? 'UPDATE' : 'CREATE',
      TemplateBody: fs.readFileSync(path.join(ROOT, 'infra', templateFile), 'utf8'),
      Parameters,
      Capabilities: ['CAPABILITY_IAM'],
      Tags
    })
  );
  try {
    await waitUntilChangeSetCreateComplete({ client: cfn, maxWaitTime: 600 }, { StackName, ChangeSetName });
  } catch {
    const { StatusReason } = await cfn.send(new DescribeChangeSetCommand({ StackName, ChangeSetName }));
    await cfn.send(new DeleteChangeSetCommand({ StackName, ChangeSetName }));
    if (/didn't contain changes|No updates/.test(StatusReason || '')) return null;
    throw new Error(`${StackName}: ${StatusReason}`);
  }
  const { Changes } = await cfn.send(new DescribeChangeSetCommand({ StackName, ChangeSetName }));
  return { ChangeSetName, Changes };
}

/** plan: print and discard. apply: execute and wait. */
async function deployStack(StackName, templateFile, Parameters) {
  const existing = await describe(StackName);
  // A first create that failed: nothing to update. Delete it (and any
  // retained table or secret it left) by hand, then deploy again.
  if (existing?.StackStatus === 'ROLLBACK_COMPLETE') {
    throw new Error(`${StackName} is ROLLBACK_COMPLETE: its first create failed; see AGENTS.md, "Deploying"`);
  }
  if (existing && !existing.StackStatus.endsWith('_COMPLETE')) {
    throw new Error(`${StackName} is ${existing.StackStatus}; wait for it or look at it by hand`);
  }
  if (!existing && mode === 'plan') {
    say(`${StackName}: does not exist yet; apply creates it from infra/${templateFile}`);
    return null;
  }
  const set = await changeSet(StackName, templateFile, Parameters, existing);
  if (!set) {
    say(`${StackName}: no changes`);
    return existing;
  }
  printChanges(StackName, set.Changes);
  if (mode === 'plan') {
    await cfn.send(new DeleteChangeSetCommand({ StackName, ChangeSetName: set.ChangeSetName }));
    return existing;
  }
  await cfn.send(new ExecuteChangeSetCommand({ StackName, ChangeSetName: set.ChangeSetName }));
  say(`${StackName}: ${existing ? 'updating' : 'creating'} (a new certificate and distribution take a while)`);
  const wait = existing ? waitUntilStackUpdateComplete : waitUntilStackCreateComplete;
  await wait({ client: cfn, maxWaitTime: 3600, minDelay: 15, maxDelay: 30 }, { StackName });
  return describe(StackName);
}

async function librarianEndpoint() {
  const endpoint = await web.send(
    new GetWebFunctionEndpointCommand({
      functionName: config.librarian.functionName,
      endpointName: config.librarian.endpointName
    })
  );
  return { url: `https://${endpoint.domainName}`, arn: endpoint.endpointArn };
}

/** JSON with sorted keys, so two policies compare by content. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function grant(endpointArn, distributionArn) {
  return {
    Version: '2012-10-17',
    Statement: [
      {
        Sid: 'CloudFrontLiveEndpointOnly',
        Effect: 'Allow',
        Principal: { Service: 'cloudfront.amazonaws.com' },
        Action: 'lambda:InvokeWebFunctionEndpoint',
        Resource: endpointArn,
        Condition: { StringEquals: { 'aws:SourceArn': distributionArn } }
      }
    ]
  };
}

async function currentPolicy(functionArn) {
  try {
    const { policy } = await web.send(new GetResourcePolicyCommand({ resourceArn: functionArn }));
    return policy ? canonical(JSON.parse(policy)) : null;
  } catch (error) {
    if (error?.name === 'ResourceNotFoundException') return null;
    throw error;
  }
}

/** CloudFront may invoke the live endpoint, from this distribution only. A different policy is refused. */
async function ensureGrant(stack) {
  const functionArn = output(stack, 'WebFunctionArn');
  const endpointArn = output(stack, 'WebLiveEndpointArn');
  const distributionArn = `arn:aws:cloudfront::${config.account}:distribution/${output(stack, 'DistributionId')}`;
  if (!functionArn || !endpointArn.startsWith(`${functionArn}/endpoint/`)) {
    throw new Error('The stack outputs do not name the function and its live endpoint');
  }
  const desired = canonical(grant(endpointArn, distributionArn));
  const actual = await currentPolicy(functionArn);
  if (actual === desired) return 'confirmed';
  if (actual !== null) throw new Error('The function has a different resource policy; look at it by hand');
  await web.send(new PutResourcePolicyCommand({ resourceArn: functionArn, policy: desired }));
  if ((await currentPolicy(functionArn)) !== desired) throw new Error('The grant was not confirmed');
  return 'installed';
}

async function smoke(stack) {
  const host = output(stack, 'DistributionDomain');
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    try {
      const response = await fetch(`https://${host}/health?probe=librarian`, { signal: AbortSignal.timeout(20000) });
      const body = await response.json();
      if (response.ok && body.ok) return body;
      say(`health ${response.status}: ${JSON.stringify(body).slice(0, 200)}`);
    } catch (error) {
      say(`health not answering yet (${error.message})`);
    }
    await new Promise((resolve) => setTimeout(resolve, 6000 * attempt));
  }
  throw new Error('The health check never passed');
}

await checkIdentity();
const dirty = git('status', '--porcelain');
if (mode === 'apply' && dirty) throw new Error('Commit first: apply deploys a commit, and the tree has changes');
const buildId = dirty ? '0'.repeat(40) : git('rev-parse', 'HEAD');

const built = await buildApp();
say(`built dist/app.zip (${built.bytes} bytes, ${built.sha256.slice(0, 12)})`);

const codeStack = await deployStack(config.stacks.code, 'code.yaml', []);
const bucket = output(codeStack, 'CodeBucket') || `mcp-thingelstad-com-code-${config.account}`;
const key = `native/app/${built.sha256}.zip`;
if (mode === 'apply') {
  const present = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key })).then(
    () => true,
    () => false
  );
  if (!present) {
    await s3.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: fs.readFileSync(built.path),
        ContentType: 'application/zip'
      })
    );
    say(`uploaded s3://${bucket}/${key}`);
  }
}

const zone = output(await describe(config.zoneStack), 'HostedZoneId');
if (!zone) throw new Error(`${config.zoneStack} has no HostedZoneId output`);
const librarian = await librarianEndpoint();
const previous = await describe(config.stacks.app);
const turnstile = process.env.TURNSTILE_MODE || parameter(previous, 'TurnstileMode') || 'off';

const appStack = await deployStack(config.stacks.app, 'mcp.yaml', [
  { ParameterKey: 'BuildId', ParameterValue: buildId },
  { ParameterKey: 'AppCode', ParameterValue: built.sha256 },
  { ParameterKey: 'CodeBucket', ParameterValue: bucket },
  { ParameterKey: 'HostedZoneId', ParameterValue: zone },
  { ParameterKey: 'LibrarianEndpoint', ParameterValue: librarian.url },
  { ParameterKey: 'LibrarianEndpointArn', ParameterValue: librarian.arn },
  { ParameterKey: 'TurnstileMode', ParameterValue: turnstile }
]);

if (mode === 'apply') {
  say(`CloudFront grant: ${await ensureGrant(appStack)}`);
  const health = await smoke(appStack);
  say(`healthy: ${JSON.stringify(health)}`);
  say(`distribution ${output(appStack, 'DistributionId')} at ${output(appStack, 'DistributionDomain')}`);
}
