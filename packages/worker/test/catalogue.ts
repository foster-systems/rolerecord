// Every page the Worker serves and every mail it sends, rendered with sample
// values: what `pages.test.ts` and `mail.test.ts` check and what `npm run design`
// renders. A new page or mail gets an entry here.
import {
  LEAVE_EXPIRED_PAGE,
  renderLeaveCodePage,
  renderLeaveConfirmPage,
  renderLeavePage,
  renderLeftPage,
  renderUnfinishedPage,
} from '../src/account.js';
import {
  CLIENT_REFUSED_PAGE,
  renderCodePage,
  renderConsentPage,
  renderLinkPage,
  renderSetPage,
  renderSignInPage,
} from '../src/consent.js';
import {
  confirmedMail,
  dailyRunMail,
  NO_ACCOUNT_PAGE,
  NOTHING_TO_WITHDRAW_PAGE,
  noticeMail,
  PAID_PAGE,
  PAY_EXPIRED_PAGE,
  PAY_LINK_EXPIRED_PAGE,
  PAYMENT_UNAVAILABLE_PAGE,
  renderNothingToPayPage,
  renderPayConfirmPage,
  renderPayPage,
  renderWithdrawConfirmPage,
  renderWithdrawnPage,
  renderWithdrawPage,
  WITHDRAW_EXPIRED_PAGE,
  WITHDRAW_UNFINISHED_PAGE,
  voucherEndsMail,
  withdrawalUnconfirmedMail,
  withdrawnMail,
} from '../src/hosting.js';
import type { Mail } from '../src/mail.js';
import { BLOCKED_MESSAGE, EXPIRED_PAGE } from '../src/pages.js';
import { codeMail } from '../src/signin.js';
import { receivedMail, supportMail } from '../src/support.js';

export const PAGES: Record<string, string> = {
  'sign-in': renderSignInPage({ pending: 'p', siteKey: 'site', available: true, message: 'Try again later.' }),
  'sign-in, check blocked': renderSignInPage({ pending: 'p', siteKey: 'site', available: true, message: BLOCKED_MESSAGE, address: 'ada@example.test' }),
  'sign-in, unavailable': renderSignInPage({ pending: 'p', siteKey: '', available: false }),
  'email code': renderCodePage({ pending: 'p', address: 'a@example.com', message: 'That code was not right.' }),
  'access code': renderConsentPage({ pending: 'p' }),
  'signed in': renderLinkPage({ finish: 'f', siteKey: 'site', available: true }),
  "you're set": renderSetPage('f', Date.UTC(2026, 11, 20)),
  'connect expired': EXPIRED_PAGE,
  'connect refused': CLIENT_REFUSED_PAGE,
  delete: renderLeavePage({ pending: 'p', siteKey: 'site', available: true }),
  'delete, unavailable': renderLeavePage({ pending: 'p', siteKey: '', available: false }),
  'delete code': renderLeaveCodePage({ pending: 'p' }),
  'delete confirm': renderLeaveConfirmPage({ pending: 'p' }),
  deleted: renderLeftPage(),
  'delete unfinished': renderUnfinishedPage(),
  'delete expired': LEAVE_EXPIRED_PAGE,
  pay: renderPayPage({ pending: 'p', siteKey: 'site', available: true }),
  'pay confirm': renderPayConfirmPage('p', { kind: 'trial', until: Date.UTC(2026, 11, 20), renews: false, deleteAt: null, hasEmail: true }),
  'pay, read-only': renderPayConfirmPage('p', { kind: 'read-only', until: Date.UTC(2026, 11, 20), renews: false, deleteAt: Date.UTC(2027, 0, 19), hasEmail: true }),
  'nothing to pay': renderNothingToPayPage({ kind: 'paid', until: Date.UTC(2027, 11, 6), renews: true, deleteAt: null, hasEmail: true }),
  'pay, no account': NO_ACCOUNT_PAGE,
  paid: PAID_PAGE,
  'pay expired': PAY_EXPIRED_PAGE,
  'pay link expired': PAY_LINK_EXPIRED_PAGE,
  'payment unavailable': PAYMENT_UNAVAILABLE_PAGE,
  withdraw: renderWithdrawPage({ pending: 'p', siteKey: 'site', available: true }),
  'withdraw confirm': renderWithdrawConfirmPage('p'),
  withdrawn: renderWithdrawnPage(Date.UTC(2027, 0, 5), true),
  'withdraw unfinished': WITHDRAW_UNFINISHED_PAGE,
  'nothing to withdraw': NOTHING_TO_WITHDRAW_PAGE,
  'withdraw expired': WITHDRAW_EXPIRED_PAGE,
};

export const MAILS: Record<string, Mail> = {
  code: codeMail('123456', 'sign-in'),
  support: supportMail('0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d'),
  'support received': receivedMail(),
  'payment notice': noticeMail({ until: Date.UTC(2026, 11, 20) }),
  'subscription confirmed': confirmedMail({ periodEnd: Date.UTC(2027, 11, 6), startedAt: Date.UTC(2026, 11, 6) }),
  'voucher ends': voucherEndsMail(Date.UTC(2027, 0, 8)),
  withdrawn: withdrawnMail(Date.UTC(2027, 0, 5)),
  'withdrawal not confirmed': withdrawalUnconfirmedMail('00000000-0000-4000-8000-000000000000'),
  'daily run failed': dailyRunMail(Date.UTC(2027, 0, 5, 4), ['payment mail 1 for 00000000-0000-4000-8000-000000000000: Resend answered 500']),
};
