// Sign-in codes go out from mcp@thingelstad.com through SES.
import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import { SIGNIN_FROM, SIGNIN_CODE_SECONDS } from './config.mjs';

let client = null;

export function signinMessage({ code, clientName }) {
  const minutes = Math.round(SIGNIN_CODE_SECONDS / 60);
  const purpose = clientName
    ? `to connect ${clientName} to the thingelstad.com MCP`
    : 'to sign in to your thingelstad.com MCP account';
  const text = [
    `Your code ${purpose}:`,
    '',
    `    ${code}`,
    '',
    `It works for ${minutes} minutes. If you did not ask for it, ignore this email: nothing happens without the code.`,
    '',
    "The thingelstad.com MCP gives AI assistants Jamie Thingelstad's archive: The Weekly Thing, the blog, the podcast and more.",
    'https://mcp.thingelstad.com/'
  ].join('\n');
  return { subject: `${code} is your thingelstad.com MCP code`, text };
}

export async function sendSigninCode({ to, code, clientName }) {
  client ||= new SESv2Client({ maxAttempts: 3 });
  const { subject, text } = signinMessage({ code, clientName });
  await client.send(
    new SendEmailCommand({
      FromEmailAddress: SIGNIN_FROM,
      Destination: { ToAddresses: [to] },
      Content: {
        Simple: {
          Subject: { Data: subject, Charset: 'UTF-8' },
          Body: { Text: { Data: text, Charset: 'UTF-8' } }
        }
      },
      ...(process.env.MCP_SES_CONFIGURATION_SET ? { ConfigurationSetName: process.env.MCP_SES_CONFIGURATION_SET } : {})
    })
  );
}
