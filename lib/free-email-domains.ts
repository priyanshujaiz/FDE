// Personal / free mailbox providers. A lead from one of these is not proof of a
// business, so it can't satisfy the "valid business email" rule on its own.
const FREE_EMAIL_DOMAINS = new Set([
  "gmail.com", "googlemail.com",
  "yahoo.com", "yahoo.co.in", "yahoo.co.uk", "yahoo.in", "ymail.com", "rocketmail.com",
  "outlook.com", "outlook.in", "hotmail.com", "hotmail.co.uk", "live.com", "msn.com",
  "icloud.com", "me.com", "mac.com",
  "aol.com",
  "proton.me", "protonmail.com", "pm.me",
  "zoho.com", "zohomail.com", "zohomail.in",
  "yandex.com", "yandex.ru",
  "mail.com", "gmx.com", "gmx.net", "gmx.de",
  "rediffmail.com",
  "fastmail.com", "tutanota.com", "tuta.io", "hey.com",
  "qq.com", "163.com",
]);

export function isFreeEmailDomain(domain: string): boolean {
  return FREE_EMAIL_DOMAINS.has(domain.toLowerCase());
}
