import * as functions from 'firebase-functions';
import { defineSecret } from 'firebase-functions/params';
import * as nodemailer from 'nodemailer';
import * as cors from 'cors';
import {
  buildManualEventUrl,
  createDemoEvent,
  InvalidSlotError,
  isValidTimeZone,
  SlotTakenError,
} from './calendar';

const spacemailUser = defineSecret('SPACEMAIL_USER');
const spacemailPass = defineSecret('SPACEMAIL_PASS');
// Fallback room, only used if the Calendar API call fails for a non-conflict reason.
const meetLink = defineSecret('GOOGLE_MEET_LINK');
const googleClientId = defineSecret('GOOGLE_CLIENT_ID');
const googleClientSecret = defineSecret('GOOGLE_CLIENT_SECRET');
const googleRefreshToken = defineSecret('GOOGLE_REFRESH_TOKEN');

const corsHandler = cors({
  origin: [
    'https://voxwel.com',
    'https://www.voxwel.com',
    'https://voxwel-web.web.app',
    'https://voxwel-web.firebaseapp.com',
    'http://localhost:3000',
  ],
});

const escapeHtml = (value: unknown): string =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Turns a Google API / OAuth error into a short, actionable reason for the owner email. */
const describeCalendarError = (error: unknown): string => {
  const err = error as {
    message?: string;
    code?: number | string;
    response?: { status?: number; data?: { error?: unknown; error_description?: string } };
  };
  const data = err?.response?.data;
  const apiError = data?.error as { message?: string } | string | undefined;
  const detail =
    data?.error_description ||
    (typeof apiError === 'string' ? apiError : apiError?.message) ||
    err?.message ||
    String(error);
  const status = err?.response?.status ?? err?.code;

  let hint = '';
  if (/invalid_grant/i.test(detail)) {
    hint =
      'Refresh token expired or revoked. If the OAuth consent screen is in "Testing", tokens expire after 7 days: publish it to Production, then rerun scripts/get-google-refresh-token.mjs and update GOOGLE_REFRESH_TOKEN.';
  } else if (/invalid_client|unauthorized_client/i.test(detail)) {
    hint = 'GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET do not match the client used to get the refresh token.';
  } else if (/has not been used|is disabled|accessNotConfigured/i.test(detail)) {
    hint = 'Enable the Google Calendar API in Google Cloud for this project.';
  } else if (/insufficient/i.test(detail)) {
    hint = 'Refresh token lacks calendar scopes. Rerun scripts/get-google-refresh-token.mjs.';
  } else if (/not ?found/i.test(detail) || status === 404) {
    hint = 'Calendar not found. Check GOOGLE_CALENDAR_ID (or remove it to use the primary calendar).';
  }

  return [status ? `[${status}]` : '', detail, hint && `Fix: ${hint}`]
    .filter(Boolean)
    .join(' ');
};

export const sendDemoBooking = functions
  .runWith({
    secrets: [
      'SPACEMAIL_USER',
      'SPACEMAIL_PASS',
      'GOOGLE_MEET_LINK',
      'GOOGLE_CLIENT_ID',
      'GOOGLE_CLIENT_SECRET',
      'GOOGLE_REFRESH_TOKEN',
    ],
  })
  .https.onRequest((req, res) => {
    corsHandler(req, res, async () => {
      if (req.method !== 'POST') {
        res.status(405).json({ error: 'Method not allowed' });
        return;
      }

      try {
        const transporter = nodemailer.createTransport({
          host: 'mail.spacemail.com',
          port: 465,
          secure: true,
          auth: {
            user: spacemailUser.value(),
            pass: spacemailPass.value(),
          },
        });

        const body = req.body || {};
        const email = String(body.email || '').trim();
        if (!EMAIL_RE.test(email)) {
          res.status(400).json({ error: 'Invalid email address' });
          return;
        }

        if (
          !String(body.name || '').trim() ||
          !String(body.meetingDate || '').trim() ||
          !String(body.meetingTime || '').trim()
        ) {
          res.status(400).json({ error: 'Name, date and time are required' });
          return;
        }

        const name = escapeHtml(body.name);
        const company = escapeHtml(body.company);
        const companySize = escapeHtml(body.companySize);
        const meetingDate = escapeHtml(body.meetingDate);
        const meetingTime = escapeHtml(body.meetingTime);
        const timezone = escapeHtml(body.timezone);
        const message = escapeHtml(body.message);
        const safeEmail = escapeHtml(email);

        // Create a calendar event with its own Google Meet room. The browser sends the
        // slot as ISO strings (meetingDateISO / meetingTimeISO) in the visitor's time zone.
        const dateISO = String(body.meetingDateISO || '').trim();
        const timeHHMM = String(body.meetingTimeISO || '').trim();
        const timeZone = String(body.timezone || '').trim();
        let calendarMeetLink = '';
        let calendarEventUrl = '';
        let calendarNote = '';

        if (dateISO && timeHHMM) {
          if (!isValidTimeZone(timeZone)) {
            res.status(400).json({ error: 'Invalid time zone' });
            return;
          }
          try {
            const event = await createDemoEvent(
              {
                clientId: googleClientId.value(),
                clientSecret: googleClientSecret.value(),
                refreshToken: googleRefreshToken.value(),
                calendarId: process.env.GOOGLE_CALENDAR_ID,
              },
              {
                name: String(body.name).trim(),
                email,
                company: String(body.company || '').trim(),
                companySize: String(body.companySize || '').trim(),
                message: String(body.message || '').trim(),
                dateISO,
                timeHHMM,
                timeZone,
              },
            );
            calendarMeetLink = event.meetLink;
            calendarEventUrl = event.eventUrl;
          } catch (calendarError) {
            if (calendarError instanceof SlotTakenError) {
              res.status(409).json({
                error: 'slot_unavailable',
                message: 'That time is no longer available. Please choose another slot.',
              });
              return;
            }
            if (calendarError instanceof InvalidSlotError) {
              res.status(400).json({ error: calendarError.message });
              return;
            }
            // Do not lose the lead: log, fall back to the static room, and flag it to the owner.
            const reason = describeCalendarError(calendarError);
            // Log only the summary: the raw Gaxios error includes the refresh token.
            console.error('Calendar event creation failed:', reason);
            calendarNote = `Calendar event was NOT created. Add this meeting to your calendar manually. Reason: ${reason}`;
          }
        } else {
          calendarNote =
            'Calendar event was NOT created: the form did not send meetingDateISO/meetingTimeISO (old cached page?). Add this meeting manually.';
        }

        const rawMeetLink = (calendarMeetLink || meetLink.value()).trim();
        const resolvedMeetLink = /^https:\/\//.test(rawMeetLink) ? rawMeetLink : '';

        // No event was created: give the owner a pre-filled "create event" link instead.
        const manualEventUrl =
          !calendarEventUrl && dateISO && timeHHMM
            ? buildManualEventUrl(
                {
                  name: String(body.name).trim(),
                  email,
                  company: String(body.company || '').trim(),
                  companySize: String(body.companySize || '').trim(),
                  message: String(body.message || '').trim(),
                  dateISO,
                  timeHHMM,
                  timeZone,
                },
                resolvedMeetLink,
              )
            : '';

        // Email 1: Confirmation to prospect
        await transporter.sendMail({
          from: '"Maduranga from VoxWel" <maduranga@voxwel.com>',
          to: email,
          replyTo: 'maduranga@voxwel.com',
          subject: `Your VoxWel Demo — ${meetingDate} at ${meetingTime}`,
          html: `
            <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 32px; color: #1e293b;">
              <div style="margin-bottom: 32px;">
                <img src="https://voxwel.com/logo.png" alt="VoxWel" height="36" />
              </div>
              <h2 style="font-size: 22px; font-weight: 700; color: #0f172a; margin-bottom: 8px;">
                Your demo is confirmed ✅
              </h2>
              <p style="color: #475569; margin-bottom: 32px;">
                Hi ${name}, here are your meeting details:
              </p>
              <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 24px; margin-bottom: 32px;">
                <table style="width: 100%; border-collapse: collapse;">
                  <tr>
                    <td style="padding: 8px 0; color: #64748b; font-size: 14px; width: 120px;">📅 Date</td>
                    <td style="padding: 8px 0; color: #0f172a; font-weight: 600;">${meetingDate}</td>
                  </tr>
                  <tr>
                    <td style="padding: 8px 0; color: #64748b; font-size: 14px;">⏰ Time</td>
                    <td style="padding: 8px 0; color: #0f172a; font-weight: 600;">${meetingTime} <span style="color:#64748b;font-weight:400;font-size:13px;">(${timezone})</span></td>
                  </tr>
                  <tr>
                    <td style="padding: 8px 0; color: #64748b; font-size: 14px;">⏱ Duration</td>
                    <td style="padding: 8px 0; color: #0f172a; font-weight: 600;">15 minutes</td>
                  </tr>
                </table>
              </div>
              <div style="text-align: center; margin-bottom: 32px;">
                <a href="${resolvedMeetLink}"
                   style="display: inline-block; background: #1abc9c; color: white; text-decoration: none;
                          padding: 14px 32px; border-radius: 8px; font-weight: 700; font-size: 16px;">
                  🔗 Join Google Meet
                </a>
              </div>
              <p style="color: #475569; font-size: 14px; line-height: 1.6; margin-bottom: 24px;">
                I'll walk you through VoxWel live — no slides, just the product.
                If you need to reschedule or have questions before the call,
                just reply to this email.
              </p>
              <div style="border-top: 1px solid #e2e8f0; padding-top: 24px; color: #64748b; font-size: 13px;">
                <strong style="color: #0f172a;">Maduranga</strong><br/>
                Founder, VoxWel<br/>
                <a href="https://voxwel.com" style="color: #1abc9c;">voxwel.com</a>
              </div>
            </div>
          `,
        });

        // Email 2: Internal copy to Madu
        await transporter.sendMail({
          from: '"VoxWel Bookings" <maduranga@voxwel.com>',
          to: 'maduranga@voxwel.com',
          subject: `New Demo Booking — ${company} — ${meetingDate} at ${meetingTime}`,
          html: `
            <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 32px; color: #1e293b;">
              <h2 style="font-size: 20px; font-weight: 700; color: #0f172a; margin-bottom: 24px;">
                📅 New Demo Booking
              </h2>
              <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 24px; margin-bottom: 24px;">
                <table style="width: 100%; border-collapse: collapse;">
                  <tr>
                    <td style="padding: 8px 0; color: #64748b; font-size: 14px; width: 140px;">Name</td>
                    <td style="padding: 8px 0; color: #0f172a; font-weight: 600;">${name}</td>
                  </tr>
                  <tr>
                    <td style="padding: 8px 0; color: #64748b; font-size: 14px;">Email</td>
                    <td style="padding: 8px 0;"><a href="mailto:${safeEmail}" style="color: #1abc9c;">${safeEmail}</a></td>
                  </tr>
                  <tr>
                    <td style="padding: 8px 0; color: #64748b; font-size: 14px;">Company</td>
                    <td style="padding: 8px 0; color: #0f172a; font-weight: 600;">${company}</td>
                  </tr>
                  <tr>
                    <td style="padding: 8px 0; color: #64748b; font-size: 14px;">Company Size</td>
                    <td style="padding: 8px 0; color: #0f172a;">${companySize}</td>
                  </tr>
                  <tr>
                    <td style="padding: 8px 0; color: #64748b; font-size: 14px;">Date</td>
                    <td style="padding: 8px 0; color: #0f172a; font-weight: 600;">${meetingDate}</td>
                  </tr>
                  <tr>
                    <td style="padding: 8px 0; color: #64748b; font-size: 14px;">Time</td>
                    <td style="padding: 8px 0; color: #0f172a; font-weight: 600;">${meetingTime} (${timezone})</td>
                  </tr>
                  <tr>
                    <td style="padding: 8px 0; color: #64748b; font-size: 14px;">Message</td>
                    <td style="padding: 8px 0; color: #0f172a;">${message || 'None'}</td>
                  </tr>
                </table>
              </div>
              ${calendarNote ? `<p style="color:#b91c1c;font-weight:600;">⚠️ ${escapeHtml(calendarNote)}</p>` : ''}
              ${manualEventUrl ? `
              <div style="margin: 16px 0 24px;">
                <a href="${escapeHtml(manualEventUrl)}"
                   style="display: inline-block; background: #0f172a; color: white; text-decoration: none;
                          padding: 12px 24px; border-radius: 8px; font-weight: 700; font-size: 15px;">
                  📆 Add to Google Calendar
                </a>
                <p style="color:#64748b;font-size:12px;margin-top:8px;">
                  Opens a pre-filled event (time, Meet link, guest). Click Save, then Send to invite the guest.
                </p>
              </div>` : ''}
              <a href="${resolvedMeetLink}" style="color: #1abc9c;">🔗 Meet Link</a>
              ${calendarEventUrl ? `<br/><a href="${escapeHtml(calendarEventUrl)}" style="color: #1abc9c;">📆 Open calendar event</a>` : ''}
            </div>
          `,
        });

        res.status(200).json({ success: true, meetLink: resolvedMeetLink });

      } catch (error) {
        console.error('Email send error:', error);
        res.status(500).json({ error: 'Failed to send email' });
      }
    });
  });
