const { checkVerifiedToken, claimVerifiedToken } = require('./otp-storage');
const { verifyRecaptcha } = require('./recaptcha');

const MAX_BODY_BYTES = 20000;

// C0/C1 control characters, line/paragraph separators, bidi overrides and
// the BOM. None of them belong in a contact form, and they are what
// header-, log- and spreadsheet-injection payloads are built from.
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029\u202A-\u202E\u2066-\u2069\uFEFF]/g;

/**
 * Turn any submitted value into a bounded, single-line string.
 * Anything that isn't text (objects, arrays, booleans) becomes ''.
 */
function cleanLine(value, max) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  return String(value)
    .replace(CONTROL_CHARS, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/**
 * Same, but line breaks are kept (free-text message).
 */
function cleanText(value, max) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  return String(value)
    .replace(/\r\n?/g, '\n')
    .replace(CONTROL_CHARS, '')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, max);
}

/**
 * Build the lead from the raw request body. Every field is coerced to a
 * clean string here, so nothing downstream sees attacker-shaped input.
 */
function cleanFormData(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};

  const interests = Array.isArray(input.productInterest)
    ? input.productInterest
    : [input.productInterest];

  return {
    firstName: cleanLine(input.firstName, 100),
    lastName: cleanLine(input.lastName, 100),
    companyName: cleanLine(input.companyName, 200),
    email: cleanLine(input.email, 254).toLowerCase(),
    // Digits only after the +, so "+1 (202) 555-1234" and "+12025551234" match
    phone: cleanLine(input.phone, 40).replace(/[\s().-]/g, ''),
    linkedinUrl: cleanLine(input.linkedinUrl, 200),
    telegram: cleanLine(input.telegram, 100),
    productInterest: interests.map((item) => cleanLine(item, 100)).filter(Boolean).slice(0, 10),
    message: cleanText(input.message, 2000),

    utm_source: cleanLine(input.utm_source, 200),
    utm_medium: cleanLine(input.utm_medium, 200),
    utm_campaign: cleanLine(input.utm_campaign, 200),
    utm_term: cleanLine(input.utm_term, 200),
    utm_content: cleanLine(input.utm_content, 200),
    page_url: cleanLine(input.page_url, 1000),
    referrer: cleanLine(input.referrer, 1000) || 'Direct'
  };
}

/**
 * Validate email format
 */
function isValidEmail(email) {
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  return emailRegex.test(email);
}

/**
 * Validate LinkedIn URL format
 */
function isValidLinkedInUrl(url) {
  const linkedinRegex = /^(https?:\/\/)?(www\.)?linkedin\.com\/(in|company)\/[\w\-]+\/?$/i;
  return linkedinRegex.test(url);
}

/**
 * Validate a lead that has been through cleanFormData
 */
function validateFormData(data) {
  const errors = [];

  if (data.firstName.length < 2) {
    errors.push('First name must be at least 2 characters');
  }

  if (!isValidEmail(data.email)) {
    errors.push('Valid email address is required');
  }

  if (!data.phone.startsWith('+')) {
    errors.push('Phone number must start with + and include country code');
  } else if (data.phone[1] === '0') {
    errors.push('Invalid country code. Country codes cannot start with 0');
  } else if (!/^\+[1-9]\d{8,17}$/.test(data.phone)) {
    errors.push('Valid phone number with country code is required');
  }

  // Validate LinkedIn URL if provided
  if (data.linkedinUrl && !isValidLinkedInUrl(data.linkedinUrl)) {
    errors.push('Please enter a valid LinkedIn profile URL (e.g., https://linkedin.com/in/yourprofile)');
  }

  return {
    valid: errors.length === 0,
    errors
  };
}

/**
 * Google Sheets runs a cell as a formula when it starts with = + - or @.
 * A leading apostrophe makes Sheets keep the value as plain text.
 * (Not applied to the phone number: it is validated as "+digits" and
 * can't carry a formula.)
 */
function sheetCell(value) {
  const text = String(value == null ? '' : value);
  return /^[=+\-@]/.test(text) ? `'${text}` : text;
}

/**
 * Send form data to the CipherBC CRM's lead-intake webhook.
 * This is the source of truth for leads.
 *
 * Auth: HMAC-SHA256 of the raw body, signed with
 * CIPHERFORM_WEBHOOK_SECRET, sent in X-CipherBC-Signature.
 *
 * Idempotent: the CRM RPC dedupes on (org, lower(email)), so a
 * resubmit of the same email returns existed=true rather than failing.
 *
 * Fire-and-forget posture: errors logged, never propagated to the
 * user. The form's success path doesn't depend on this destination.
 */
async function sendToCipherBc(data) {
  const url = process.env.CIPHERFORM_WEBHOOK_URL;
  const secret = process.env.CIPHERFORM_WEBHOOK_SECRET;

  if (!url || !secret) {
    console.log('CipherBC webhook not configured — skipping');
    return { success: true, skipped: true };
  }

  try {
    // Use Node's built-in crypto on Netlify Functions (Node runtime).
    // Browser polyfills are not needed here.
    const crypto = require('node:crypto');

    const payload = {
      // Identity
      firstName: data.firstName,
      lastName: data.lastName || '',
      fullName: [data.firstName, data.lastName].filter(Boolean).join(' '),
      company: data.companyName || '',
      email: data.email,
      phone: data.phone,
      linkedinUrl: data.linkedinUrl || '',
      telegram: data.telegram || '',
      productInterest: Array.isArray(data.productInterest)
        ? data.productInterest.join(', ')
        : (data.productInterest || ''),
      message: data.message || '',

      // Source attribution (typed, in the canonical naming the
      // CRM's RPC expects — utmSource not utm_source).
      utmSource: data.utm_source || '',
      utmMedium: data.utm_medium || '',
      utmCampaign: data.utm_campaign || '',
      utmTerm: data.utm_term || '',
      utmContent: data.utm_content || '',
      pageUrl: data.page_url || '',
      referrer: data.referrer || '',

      // Provenance
      submittedAt: data.submittedAt || new Date().toISOString(),
      source: 'cipherform'
    };

    const rawBody = JSON.stringify(payload);
    const signature = crypto
      .createHmac('sha256', secret)
      .update(rawBody)
      .digest('hex');

    // There is no queue behind this call — a failed sync is a lost
    // lead until someone replays the Sheets log. The CRM can
    // 502 transiently (cold boot, upstream hiccup), so retry once
    // after a short pause. Each attempt is capped at 8s so both
    // attempts plus the pause fit inside the function's time budget.
    let lastError;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-CipherBC-Signature': signature
          },
          body: rawBody,
          signal: AbortSignal.timeout(8000)
        });

        if (!response.ok) {
          const errBody = await response.text().catch(() => '<no-body>');
          throw new Error(`CipherBC webhook ${response.status}: ${errBody}`);
        }

        const result = await response.json().catch(() => ({}));
        console.log(
          '✓ Lead synced to CipherBC CRM',
          result.existed ? '(already existed)' : `(new id: ${result.leadId})`
        );
        return { success: true, leadId: result.leadId, existed: result.existed };
      } catch (error) {
        lastError = error;
        console.warn(`CipherBC attempt ${attempt}/2 failed:`, error.message);
        if (attempt < 2) {
          await new Promise((resolve) => setTimeout(resolve, 1500));
        }
      }
    }

    console.error('CipherBC webhook error:', lastError.message);
    // Never fail the form submission on this branch — it's auxiliary.
    return { success: false, error: lastError.message };
  } catch (error) {
    console.error('CipherBC webhook error:', error.message);
    // Never fail the form submission on this branch — it's auxiliary.
    return { success: false, error: error.message };
  }
}

/**
 * Send form data to webhook (Google Sheets) with UTM tracking
 */
async function sendToWebhook(data) {
  const webhookUrl = process.env.FORM_SUBMISSION_WEBHOOK;

  if (!webhookUrl) {
    console.log('No webhook configured - skipping webhook submission');
    return { success: true, skipped: true };
  }

  try {
    const payload = {
      // Contact Information
      firstName: sheetCell(data.firstName),
      lastName: sheetCell(data.lastName),
      companyName: sheetCell(data.companyName),
      email: sheetCell(data.email),
      phone: data.phone,
      linkedinUrl: sheetCell(data.linkedinUrl),
      telegram: sheetCell(data.telegram),
      productInterest: sheetCell(data.productInterest.join(', ')),
      message: sheetCell(data.message),

      // UTM Tracking Parameters
      utmSource: sheetCell(data.utm_source),
      utmMedium: sheetCell(data.utm_medium),
      utmCampaign: sheetCell(data.utm_campaign),
      utmTerm: sheetCell(data.utm_term),
      utmContent: sheetCell(data.utm_content),

      // Page Tracking
      pageUrl: sheetCell(data.page_url),
      referrer: sheetCell(data.referrer),

      // Metadata
      timestamp: new Date().toISOString(),
      source: 'otp-form'
    };

    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload),
      // Generous: Apps Script is slow to respond, and giving up early
      // only loses the confirmation that the row was written.
      signal: AbortSignal.timeout(20000)
    });

    if (!response.ok) {
      throw new Error(`Webhook returned ${response.status}`);
    }

    console.log('✓ Data logged to Google Sheets with UTM tracking');
    return { success: true };
  } catch (error) {
    console.error('Webhook error:', error);
    // Don't fail the form submission if webhook fails
    return { success: false, error: error.message };
  }
}

/**
 * Lark card text is "lark_md". Strip angle brackets so user input can't
 * inject <at> / <a> tags, square brackets so it can't build
 * [label](url) links that hide where they point, and collapse
 * whitespace so the card stays tidy.
 */
function larkText(value, max = 600) {
  const text = String(value == null ? '' : value)
    .replace(/[<>\[\]]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '—';
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * Notify the BD team in Lark that a new lead has been recorded.
 *
 * Uses a Lark group "custom bot" incoming webhook. Set
 * LARK_WEBHOOK_URL (required) and LARK_WEBHOOK_SECRET (only if the bot
 * was created with "Signature verification" turned on).
 *
 * Fires after the CipherBC CRM sync so the card can deep-link to the
 * lead. If the CRM sync failed, the card still goes out but carries a
 * warning so nobody assumes the lead is in the pipeline.
 *
 * Fire-and-forget: errors logged, never propagated to the user.
 */
async function sendToLark(data, crmResult) {
  const webhookUrl = process.env.LARK_WEBHOOK_URL;
  const secret = process.env.LARK_WEBHOOK_SECRET;

  if (!webhookUrl) {
    console.log('Lark webhook not configured (missing LARK_WEBHOOK_URL) — skipping');
    return { success: true, skipped: true };
  }

  try {
    const fullName = [data.firstName, data.lastName].filter(Boolean).join(' ');
    const company = data.companyName || '';
    const products = Array.isArray(data.productInterest)
      ? data.productInterest.join(', ')
      : (data.productInterest || '');

    // CRM deep link — base derived from the CRM webhook URL so
    // staging/prod point at the right dashboard automatically.
    let crmLeadUrl = '';
    if (crmResult && crmResult.leadId) {
      let base = 'https://crm.cipherbc.com';
      try {
        base = new URL(process.env.CIPHERFORM_WEBHOOK_URL).origin;
      } catch (_) {
        // keep default
      }
      crmLeadUrl = `${base}/dashboard/leads/${crmResult.leadId}`;
    }

    // Header colour + status line reflect what actually happened in the CRM.
    let template = 'green';
    let statusLine = '';
    if (!crmResult || crmResult.skipped) {
      template = 'orange';
      statusLine = '⚠️ CRM sync is not configured on this deployment — lead is only in the Sheets log.';
    } else if (!crmResult.success) {
      template = 'red';
      statusLine = `🚨 **CRM sync failed** — lead is NOT in the CRM yet. Replay it from the Sheets log. (${larkText(crmResult.error, 160)})`;
    } else if (crmResult.existed) {
      template = 'blue';
      statusLine = '🔁 This email already existed in the CRM — treat as a repeat enquiry from an existing lead.';
    }

    const utm = [];
    if (data.utm_source) utm.push(`source=${data.utm_source}`);
    if (data.utm_medium) utm.push(`medium=${data.utm_medium}`);
    if (data.utm_campaign) utm.push(`campaign=${data.utm_campaign}`);
    if (data.utm_term) utm.push(`term=${data.utm_term}`);
    if (data.utm_content) utm.push(`content=${data.utm_content}`);

    const field = (label, value) => ({
      is_short: true,
      text: { tag: 'lark_md', content: `**${label}**\n${larkText(value, 200)}` }
    });

    const elements = [
      {
        tag: 'div',
        fields: [
          field('Name', fullName),
          field('Company', company),
          field('Email', data.email),
          field('Phone', data.phone),
          field('Telegram / WhatsApp', data.telegram),
          field('LinkedIn', data.linkedinUrl)
        ]
      },
      {
        tag: 'div',
        text: { tag: 'lark_md', content: `**Product interest**\n${larkText(products, 300)}` }
      },
      {
        tag: 'div',
        text: { tag: 'lark_md', content: `**Enquiry**\n${larkText(data.message, 800)}` }
      },
      {
        tag: 'note',
        elements: [
          {
            tag: 'plain_text',
            content: [
              `Page: ${larkText(data.page_url, 160)}`,
              `Referrer: ${larkText(data.referrer, 120)}`,
              utm.length ? `UTM: ${larkText(utm.join(' · '), 240)}` : null,
              `Submitted: ${data.submittedAt || new Date().toISOString()}`
            ].filter(Boolean).join('\n')
          }
        ]
      }
    ];

    if (statusLine) {
      elements.unshift({ tag: 'div', text: { tag: 'lark_md', content: statusLine } });
    }

    if (crmLeadUrl) {
      elements.push({
        tag: 'action',
        actions: [
          {
            tag: 'button',
            type: 'primary',
            text: { tag: 'plain_text', content: 'Open lead in CRM' },
            url: crmLeadUrl
          }
        ]
      });
    }

    // @everyone in the group so every BD gets pinged.
    elements.push({
      tag: 'div',
      text: { tag: 'lark_md', content: '<at id=all></at> new lead — please pick it up.' }
    });

    const title = `🆕 New lead: ${larkText(fullName, 60)}${company ? ` · ${larkText(company, 60)}` : ''}`;

    const body = {
      msg_type: 'interactive',
      card: {
        config: { wide_screen_mode: true },
        header: {
          template,
          title: { tag: 'plain_text', content: title }
        },
        elements
      }
    };

    // Optional signature verification (Lark custom bot "Signature verification").
    // sign = base64( HMAC-SHA256( key = "<timestamp>\n<secret>", msg = "" ) )
    if (secret) {
      const crypto = require('node:crypto');
      const timestamp = Math.floor(Date.now() / 1000).toString();
      body.timestamp = timestamp;
      body.sign = crypto
        .createHmac('sha256', `${timestamp}\n${secret}`)
        .update('')
        .digest('base64');
    }

    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(6000)
    });

    const result = await response.json().catch(() => ({}));

    // New-style bots answer {code:0,msg:"success"}; legacy ones {StatusCode:0}.
    const code = result.code ?? result.StatusCode;
    if (!response.ok || (code !== undefined && code !== 0)) {
      throw new Error(`Lark webhook ${response.status}: ${JSON.stringify(result)}`);
    }

    console.log('✓ BD team notified in Lark');
    return { success: true };
  } catch (error) {
    console.error('Lark notification error:', error.message);
    // Never fail the form submission on this branch — it's auxiliary.
    return { success: false, error: error.message };
  }
}

/**
 * Netlify Function Handler
 */
exports.handler = async (event) => {
  // CORS headers
  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Content-Type': 'application/json'
  };

  // Handle preflight
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers, body: '' };
  }

  // Only accept POST
  if (event.httpMethod !== 'POST') {
    return {
      statusCode: 405,
      headers,
      body: JSON.stringify({ error: 'Method not allowed' })
    };
  }

  try {
    if ((event.body || '').length > MAX_BODY_BYTES) {
      return {
        statusCode: 413,
        headers,
        body: JSON.stringify({ error: 'Submission is too large.' })
      };
    }

    let rawData;
    try {
      rawData = JSON.parse(event.body || '{}');
    } catch (_) {
      return {
        statusCode: 400,
        headers,
        body: JSON.stringify({ error: 'Invalid request.' })
      };
    }
    if (!rawData || typeof rawData !== 'object' || Array.isArray(rawData)) {
      rawData = {};
    }

    // Everything past this point works on cleaned strings only
    const sanitizedData = { ...cleanFormData(rawData), submittedAt: new Date().toISOString() };

    // Validate form data
    const validation = validateFormData(sanitizedData);

    if (!validation.valid) {
      console.error('Validation failed:', validation.errors);
      return {
        statusCode: 400,
        headers,
        body: JSON.stringify({
          error: 'Validation failed: ' + validation.errors.join(', '),
          errors: validation.errors
        })
      };
    }

    // Spam gate: the email must have been verified by OTP. verify-otp
    // hands the browser a signed proof for that address; without a
    // valid one nothing is logged, synced or announced.
    const verification = checkVerifiedToken(rawData.verificationToken, sanitizedData.email);

    if (!verification.valid) {
      console.warn('Rejected unverified submission for:', sanitizedData.email);
      return {
        statusCode: 403,
        headers,
        body: JSON.stringify({
          error: verification.expired
            ? 'Your email verification has expired. Please verify your email again.'
            : 'Please verify your email address before submitting.',
          code: 'EMAIL_NOT_VERIFIED'
        })
      };
    }

    // Bot check (reCAPTCHA v3) on the submission itself. Runs before the
    // proof is consumed, so a failed check can simply be retried.
    const clientIp = event.headers['x-nf-client-connection-ip']
      || (event.headers['x-forwarded-for'] || '').split(',')[0].trim();
    const captcha = await verifyRecaptcha(rawData.recaptchaToken, 'submit_form', clientIp);

    if (!captcha.ok) {
      console.warn('Rejected submission on reCAPTCHA for:', sanitizedData.email);
      return {
        statusCode: 403,
        headers,
        body: JSON.stringify({ error: captcha.message, code: 'CAPTCHA_FAILED' })
      };
    }

    const submitted = {
      success: true,
      message: 'Form submitted successfully',
      data: {
        firstName: sanitizedData.firstName,
        lastName: sanitizedData.lastName,
        email: sanitizedData.email
      }
    };

    // One verification records one lead. A second request carrying the
    // same proof is either the visitor's browser retrying after a dropped
    // response (their lead is already recorded) or a replay; both get the
    // same answer and nothing is logged, synced or announced again.
    const firstUse = await claimVerifiedToken(event, verification.nonce);

    if (!firstUse) {
      console.warn('Ignored repeat submission on a used verification for:', sanitizedData.email);
      return { statusCode: 200, headers, body: JSON.stringify(submitted) };
    }

    console.log('Form submission received:', {
      firstName: sanitizedData.firstName,
      lastName: sanitizedData.lastName,
      email: sanitizedData.email,
      phone: sanitizedData.phone,
      companyName: sanitizedData.companyName,
      productInterest: sanitizedData.productInterest,
      timestamp: sanitizedData.submittedAt
    });

    // 1. Audit log to Google Sheets. The request leaves first, so the
    //    row is on its way even if the CRM leg runs long. Apps Script
    //    can take many seconds to answer, so it is not waited on here:
    //    the CRM sync and the Lark ping run alongside it.
    const sheetsLog = sendToWebhook(sanitizedData);

    // 2. Record the lead in the CipherBC CRM — the source of truth.
    const cipherBcResult = await sendToCipherBc(sanitizedData);

    if (cipherBcResult.success && !cipherBcResult.skipped) {
      console.log(
        '✓ Lead recorded in CipherBC CRM',
        cipherBcResult.existed ? '(existing)' : `(new id: ${cipherBcResult.leadId})`
      );
    } else if (!cipherBcResult.skipped) {
      console.warn('CipherBC sync failed, but form accepted:', cipherBcResult.error);
    }

    // 3. Ping the BD team in Lark now that the lead is recorded.
    const larkResult = await sendToLark(sanitizedData, cipherBcResult);

    if (!larkResult.success) {
      console.warn('Lark notification failed, but form accepted:', larkResult.error);
    }

    // The Sheets call has been running all along; collect its result
    const webhookResult = await sheetsLog;

    if (webhookResult.success && !webhookResult.skipped) {
      console.log('✓ Form data sent to webhook successfully');
    } else if (!webhookResult.skipped) {
      console.warn('Webhook submission failed, but form accepted');
    }

    // Always return success to user (Sheets log records every submission for verification)
    return {
      statusCode: 200,
      headers,
      body: JSON.stringify(submitted)
    };

  } catch (error) {
    console.error('Error in submit-form function:', error);

    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({
        error: 'An unexpected error occurred. Please try again.'
      })
    };
  }
};
