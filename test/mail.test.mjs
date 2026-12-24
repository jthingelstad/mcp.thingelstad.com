import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mailName, signinMessage } from '../src/mail.mjs';

test('the sign-in mail names an app only by what reads as a name', () => {
  for (const name of [
    'Claude',
    'ChatGPT',
    'Claude Code (thingelstad)',
    'An MCP client',
    'Émile’s app'.replace('’', "'")
  ]) {
    assert.equal(mailName(name), name);
  }
  for (const name of [
    'Your account is locked: https://evil.example/fix',
    'evil.example',
    'Support, call 1 800 555 0199',
    'Dear reader please open the page you were sent and enter this'
  ]) {
    assert.equal(mailName(name), 'an app');
  }
  assert.match(signinMessage({ code: '1', clientName: 'evil.example' }).text, /^Your code to connect an app to the/);
  assert.match(signinMessage({ code: '1' }).text, /^Your code to sign in to your/);
});
