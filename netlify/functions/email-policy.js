// Which email domains may request a verification code.
//
// The OTP only proves that somebody can read the inbox, so throwaway
// inboxes (mailinator and friends) pass it trivially. They are refused
// here, before any email is sent.
//
// Sources, merged:
//   - the `disposable-email-domains` package (exact + wildcard lists)
//   - EXTRA_BLOCKED below — domains seen abusing the forms
//   - BLOCKED_EMAIL_DOMAINS env var — comma-separated, for adding a
//     domain from the Netlify dashboard without a code change
//   - reserved domains that can never receive mail (example.com, .test…)
//
// ALLOWED_EMAIL_DOMAINS (env, comma-separated) overrides all of the
// above, in case a real client's domain is ever listed by mistake.

const EXTRA_BLOCKED = [
  'euploading.com'
];

const RESERVED_DOMAINS = ['example.com', 'example.net', 'example.org'];
const RESERVED_TLDS = ['test', 'example', 'invalid', 'localhost', 'local'];

function fromEnv(name) {
  return String(process.env[name] || '')
    .split(',')
    .map((d) => d.trim().toLowerCase().replace(/^@/, ''))
    .filter(Boolean);
}

let lists = null;

function load() {
  if (lists) return lists;

  let exact = [];
  let wildcard = [];
  try {
    exact = require('disposable-email-domains');
    wildcard = require('disposable-email-domains/wildcard.json');
  } catch (error) {
    console.error('Disposable domain list unavailable:', error.message);
  }

  lists = {
    exact: new Set(exact),
    // Matched against the domain and every parent domain of it
    suffix: new Set([...wildcard, ...EXTRA_BLOCKED, ...RESERVED_DOMAINS, ...fromEnv('BLOCKED_EMAIL_DOMAINS')]),
    allowed: new Set(fromEnv('ALLOWED_EMAIL_DOMAINS'))
  };
  return lists;
}

/**
 * True when `email` is on a disposable or undeliverable domain.
 */
function isBlockedEmailDomain(email) {
  const at = String(email || '').lastIndexOf('@');
  if (at === -1) return false;

  const domain = String(email).slice(at + 1).trim().toLowerCase().replace(/\.$/, '');
  if (!domain) return false;

  const { exact, suffix, allowed } = load();
  const labels = domain.split('.');

  // sub.domain.tld -> [sub.domain.tld, domain.tld]
  const candidates = [];
  for (let i = 0; i <= labels.length - 2; i++) {
    candidates.push(labels.slice(i).join('.'));
  }

  if (candidates.some((d) => allowed.has(d))) return false;
  if (RESERVED_TLDS.includes(labels[labels.length - 1])) return true;
  if (exact.has(domain)) return true;
  return candidates.some((d) => suffix.has(d));
}

module.exports = { isBlockedEmailDomain };
