// Sign-in codes go out from mcp@thingelstad.com through SES.
import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import { SIGNIN_FROM, SIGNIN_CODE_SECONDS } from './config.mjs';

let client = null;

// Anyone can register an app under any name, and this mail goes to an address
// they type. A name goes in only when it reads as one: no web address, no
// phone number, no sentence.
export function mailName(name) {
  const plain = /^[\p{L}\p{N} ()'&+_-]{1,40}$/u.test(name);
  return plain && (name.match(/\d/g) || []).length < 5 ? name : 'an app';
}

export function signinMessage({ code, clientName }) {
  const minutes = Math.round(SIGNIN_CODE_SECONDS / 60);
  const purpose = clientName
    ? `to connect ${mailName(clientName)} to the thingelstad.com MCP`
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
