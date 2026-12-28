'use strict';

const crypto = require('node:crypto');
const { PutCommand, UpdateCommand } = require('@aws-sdk/lib-dynamodb');
const { SendEmailCommand } = require('@aws-sdk/client-sesv2');

module.exports = function createEmailAuth({
  ddb, ses, table, sender, secret, allowlist, createSession, response,
  now = Date.now, logger = console,
}) {
  const lifetime = 10 * 60;
  const maxAttempts = 5;

  function emailAddress(value) {
    if (typeof value !== 'string') return null;
    const email = value.trim().toLowerCase();
    return email.length <= 254 && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)
      ? email : null;
  }

  function digest(value) {
    return crypto.createHmac('sha256', secret).update(value).digest('hex');
  }

  async function limit(key, maximum, time) {
    const result = await ddb.send(new UpdateCommand({
      TableName: table, Key: { pk: 'emailauth#rate#' + key + '#' + Math.floor(time / 86400) },
      UpdateExpression: 'SET #count = if_not_exists(#count, :zero) + :one, #ttl = :ttl',
      ExpressionAttributeNames: { '#count': 'count', '#ttl': 'ttl' },
      ExpressionAttributeValues: { ':zero': 0, ':one': 1, ':ttl': time + 86400 },
      ReturnValues: 'ALL_NEW',
    }));
    return result.Attributes.count > maximum;
  }

  function failure(error) {
    if (error.name === 'ConditionalCheckFailedException') {
      return response(429, { error: 'Please wait a minute before requesting another code.' });
    }
    logger.error('Email sign-in failed:', error.name);
    return response(503, {
      error: 'Email sign-in is unavailable. Please try again later, use Google, or continue without signing in.',
    });
  }

  async function request(body, sourceIp) {
    const email = emailAddress(body.email);
    if (!email) return response(400, { error: 'Enter a valid email address.' });
    if (!sender || !ses || !secret || secret.length < 32) return failure(new Error('Email authentication not configured'));
    if (!sourceIp) return response(400, { error: 'Unable to verify this request. Please try again.' });
    if (allowlist.length && !allowlist.includes(email)) {
      return response(403, { error: 'Your email is not on the TagScanner access list.' });
    }
    try {
      const time = Math.floor(now() / 1000);
      const emailHash = digest('email:' + email);
      if (await limit('send-global', 500, time) ||
          await limit('send-ip:' + digest(sourceIp), 20, time) ||
          await limit('send-email:' + emailHash, 5, time)) {
        return response(429, { error: 'Too many code requests. Please try again tomorrow.' });
      }
      await ddb.send(new PutCommand({
        TableName: table,
        Item: { pk: 'emailauth#cooldown#' + emailHash, nextSendAt: time + 60, ttl: time + 60 },
        ConditionExpression: 'attribute_not_exists(pk) OR nextSendAt <= :now',
        ExpressionAttributeValues: { ':now': time },
      }));
      const requestId = crypto.randomUUID();
      const code = String(crypto.randomInt(100000, 1000000));
      const key = { pk: 'emailauth#code#' + requestId };
      await ddb.send(new PutCommand({
        TableName: table,
        Item: {
          ...key, emailHash, codeHash: digest(requestId + ':' + code),
          attempts: 0, consumed: false, delivered: false, ttl: time + lifetime,
        },
        ConditionExpression: 'attribute_not_exists(pk)',
      }));
      await ses.send(new SendEmailCommand({
        FromEmailAddress: sender,
        Destination: { ToAddresses: [email] },
        Content: { Simple: {
          Subject: { Data: 'Your TagScanner sign-in code', Charset: 'UTF-8' },
          Body: {
            Text: {
              Data: 'Your TagScanner sign-in code is ' + code + '.\n\n' +
                'Enter this code in TagScanner to finish signing in.\n' +
                'It expires in 10 minutes and can be used once. Do not share it.\n' +
                'If you did not request this code, ignore this email.',
              Charset: 'UTF-8',
            },
            Html: {
              Charset: 'UTF-8',
              Data: `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Your TagScanner sign-in code</title></head>
<body style="margin:0;padding:0;background-color:#f3f4f6;font-family:Arial,Helvetica,sans-serif;color:#374151;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="#f3f4f6">
    <tr><td align="center" style="padding:32px 16px;">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:520px;background-color:#ffffff;border:1px solid #e5e7eb;border-radius:12px;">
        <tr><td bgcolor="#1e293b" style="padding:24px 28px;border-radius:12px 12px 0 0;">
          <p style="margin:0;color:#61dafb;font-size:14px;font-weight:bold;letter-spacing:2px;">TAGSCANNER</p>
        </td></tr>
        <tr><td style="padding:28px;">
          <h1 style="margin:0 0 12px;color:#111827;font-size:24px;line-height:1.3;">Your sign-in code</h1>
          <p style="margin:0 0 24px;font-size:15px;line-height:1.6;">Enter this code in TagScanner to finish signing in.</p>
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
            <tr><td align="center" bgcolor="#eff6ff" style="padding:20px 12px;border:1px solid #dbeafe;border-radius:8px;">
              <p style="margin:0;color:#1e3a8a;font-family:Consolas,'Courier New',monospace;font-size:32px;font-weight:bold;letter-spacing:4px;line-height:1.4;">${code}</p>
            </td></tr>
          </table>
          <p style="margin:20px 0 0;font-size:14px;line-height:1.6;">Expires in <strong>10 minutes</strong> and can be used <strong>once</strong>.</p>
          <p style="margin:12px 0 0;font-size:14px;line-height:1.6;">For your security, do not share this code.</p>
        </td></tr>
        <tr><td style="padding:20px 28px;border-top:1px solid #e5e7eb;">
          <p style="margin:0;color:#6b7280;font-size:12px;line-height:1.6;">Didn't request this code? You can safely ignore this email.</p>
        </td></tr>
      </table>
      <p style="margin:16px 0 0;color:#6b7280;font-size:12px;">TagScanner &middot; Adobe Tags property inspector</p>
    </td></tr>
  </table>
</body>
</html>`,
            },
          },
        } },
      }));
      await ddb.send(new UpdateCommand({
        TableName: table, Key: key,
        UpdateExpression: 'SET delivered = :true',
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeValues: { ':true': true },
      }));
      return response(200, { requestId, expiresIn: lifetime });
    } catch (error) {
      return failure(error);
    }
  }

  async function verify(body, sourceIp) {
    const email = emailAddress(body.email);
    if (!email || typeof body.requestId !== 'string' ||
        !/^[0-9a-f-]{36}$/.test(body.requestId) ||
        typeof body.code !== 'string' || !/^\d{6}$/.test(body.code)) {
      return response(400, { error: 'Enter the six-digit code sent to your email address.' });
    }
    if (!sender || !ses || !secret || secret.length < 32) return failure(new Error('Email authentication not configured'));
    if (!sourceIp) return response(400, { error: 'Unable to verify this request. Please try again.' });
    try {
      const time = Math.floor(now() / 1000);
      if (await limit('verify-ip:' + digest(sourceIp), 50, time)) {
        return response(429, { error: 'Too many verification attempts. Please try again tomorrow.' });
      }
      const key = { pk: 'emailauth#code#' + body.requestId };
      const emailHash = digest('email:' + email);
      let challenge;
      try {
        const result = await ddb.send(new UpdateCommand({
          TableName: table, Key: key,
          UpdateExpression: 'SET attempts = attempts + :one',
          ConditionExpression: 'attribute_exists(pk) AND #ttl > :now AND emailHash = :email AND #consumed = :false AND delivered = :true AND attempts < :max',
          ExpressionAttributeNames: { '#ttl': 'ttl', '#consumed': 'consumed' },
          ExpressionAttributeValues: {
            ':one': 1, ':now': time, ':email': emailHash, ':false': false, ':true': true, ':max': maxAttempts,
          },
          ReturnValues: 'ALL_NEW',
        }));
        challenge = result.Attributes;
      } catch (error) {
        if (error.name !== 'ConditionalCheckFailedException') throw error;
        return response(401, { error: 'Code is invalid, expired, or already used. Request a new code.' });
      }
      const codeHash = digest(body.requestId + ':' + body.code);
      if (!crypto.timingSafeEqual(Buffer.from(codeHash, 'hex'), Buffer.from(challenge.codeHash, 'hex'))) {
        return response(401, { error: 'Incorrect code. Please try again or request a new code.' });
      }
      try {
        await ddb.send(new UpdateCommand({
          TableName: table, Key: key,
          UpdateExpression: 'SET #consumed = :true',
          ConditionExpression: '#consumed = :false AND #ttl > :now AND emailHash = :email AND codeHash = :code AND attempts <= :max',
          ExpressionAttributeNames: { '#ttl': 'ttl', '#consumed': 'consumed' },
          ExpressionAttributeValues: {
            ':true': true, ':false': false, ':now': time, ':email': emailHash, ':code': codeHash, ':max': maxAttempts,
          },
        }));
      } catch (error) {
        if (error.name !== 'ConditionalCheckFailedException') throw error;
        return response(401, { error: 'Code is expired or already used. Request a new code.' });
      }
      const id = 'email#' + crypto.createHash('sha256').update(email).digest('hex');
      return await createSession({ id, email, name: email, picture: '', analyticsConsent: body.analyticsConsent === true });
    } catch (error) {
      return failure(error);
    }
  }

  return { request, verify };
};
