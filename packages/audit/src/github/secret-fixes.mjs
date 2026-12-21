/**
 * Where each kind of committed secret is revoked or rotated: the page a person opens before they
 * close the alert. GitHub names the type ("Google API Key", "Telegram Bot Token"); the first entry
 * whose pattern matches gives the steps and links. A type with no entry gets the generic advice and
 * only the alert's own link.
 */
const issuers = [
  { match: /^google (api key|oauth)|^google cloud|gcp/i, issuer: "Google Cloud", steps: ["Google Cloud console, APIs & Services, Credentials: open the key, Regenerate key (or Delete it), and restrict the new one to the APIs and sites that use it.", "Put the new key where the old one was used, then close the alert as revoked."], links: [{ label: "Google Cloud credentials", url: "https://console.cloud.google.com/apis/credentials" }] },
  { match: /telegram/i, issuer: "Telegram's BotFather", steps: ["In Telegram, message @BotFather: /revoke, pick the bot. It gives a new token.", "Put the new token where the old one was used, then close the alert as revoked."], links: [{ label: "BotFather", url: "https://t.me/BotFather" }] },
  { match: /aws|amazon/i, issuer: "AWS IAM", steps: ["AWS console, IAM, Users, the user, Security credentials: make a new access key, then deactivate and delete the leaked one.", "Check CloudTrail for use of the old key before deleting it."], links: [{ label: "AWS IAM users", url: "https://console.aws.amazon.com/iam/home#/users" }] },
  { match: /github/i, issuer: "GitHub", steps: ["GitHub, Settings, Developer settings: delete the token, then make a new one with the least it needs."], links: [{ label: "GitHub fine-grained tokens", url: "https://github.com/settings/personal-access-tokens" }, { label: "GitHub classic tokens", url: "https://github.com/settings/tokens" }] },
  { match: /cloudflare/i, issuer: "Cloudflare", steps: ["Cloudflare, My Profile, API Tokens: Roll the token (or delete it and make a new one)."], links: [{ label: "Cloudflare API tokens", url: "https://dash.cloudflare.com/profile/api-tokens" }] },
  { match: /anthropic/i, issuer: "the Claude Console", steps: ["Claude Console, Settings, API keys: disable and delete the key, then make a new one."], links: [{ label: "Claude Console API keys", url: "https://console.anthropic.com/settings/keys" }] },
  { match: /openai/i, issuer: "OpenAI", steps: ["OpenAI platform, API keys: revoke the key, then make a new one."], links: [{ label: "OpenAI API keys", url: "https://platform.openai.com/api-keys" }] },
  { match: /stripe/i, issuer: "Stripe", steps: ["Stripe Dashboard, Developers, API keys: Roll key."], links: [{ label: "Stripe API keys", url: "https://dashboard.stripe.com/apikeys" }] },
  { match: /slack/i, issuer: "Slack", steps: ["Slack API, Your Apps, the app, OAuth & Permissions (or Incoming Webhooks): revoke the token or webhook and reinstall."], links: [{ label: "Slack apps", url: "https://api.slack.com/apps" }] },
  { match: /discord/i, issuer: "Discord", steps: ["Discord Developer Portal, the application, Bot: Reset Token. A leaked webhook: delete it in the channel's Integrations."], links: [{ label: "Discord applications", url: "https://discord.com/developers/applications" }] },
  { match: /npm/i, issuer: "npm", steps: ["npmjs.com, Access Tokens: delete the token, then make a new granular one."], links: [{ label: "npm access tokens", url: "https://www.npmjs.com/settings/~/tokens" }] },
  { match: /hugging ?face/i, issuer: "Hugging Face", steps: ["Hugging Face, Settings, Access Tokens: invalidate and refresh the token."], links: [{ label: "Hugging Face tokens", url: "https://huggingface.co/settings/tokens" }] },
  { match: /twilio/i, issuer: "Twilio", steps: ["Twilio Console, API keys & tokens: make a new key and delete the leaked one (or rotate the auth token)."], links: [{ label: "Twilio API keys", url: "https://console.twilio.com/us1/account/keys-credentials/api-keys" }] },
  { match: /azure|microsoft/i, issuer: "Microsoft Azure", steps: ["Azure portal: regenerate the key on the resource it belongs to (Keys and Endpoint, or Access keys)."], links: [{ label: "Azure portal", url: "https://portal.azure.com/" }] },
];

/**
 * @param {string} type GitHub's name for the secret type
 * @param {string | undefined} alertUrl the alert's own page
 * @returns {{ summary: string, steps: string[], link?: string, links: Array<{ label: string, url: string }> }}
 */
export function secretFix(type, alertUrl) {
  const issuer = issuers.find((entry) => entry.match.test(String(type ?? "")));
  const close = alertUrl ? [{ label: "The alert, to close as revoked", url: alertUrl }] : [];
  if (!issuer) {
    return { summary: "Revoke or rotate the secret where it was issued, then close the alert as revoked. Removing it from the code does not take it out of the history.", steps: [], link: alertUrl, links: close };
  }
  return {
    summary: `Rotate it in ${issuer.issuer}, then close the alert as revoked. Removing it from the code does not take it out of the history.`,
    steps: [...issuer.steps, "A value that was only ever a test placeholder: close the alert as \"Used in tests\" instead."],
    link: issuer.links[0].url,
    links: [...issuer.links, ...close],
  };
}
