export type Mail = { to: string; subject: string; text: string };

/**
 * `MAIL_URL` is a service of yours that sends email. Each one goes there as a POST with `to`, `subject` and `text` as
 * JSON, and `MAIL_KEY` as the bearer token. Without it, email is printed in the terminal, and the pages say so.
 */
export const mailIsOn = () => !!process.env.MAIL_URL;

export async function sendMail({ to, subject, text }: Mail) {
  const { MAIL_URL: url, MAIL_KEY: key } = process.env;
  if (!url) return console.log(`\nEmail to ${to}\n${subject}\n${text}\n`);
  const response = await fetch(url, {
    method: "POST", headers: { "content-type": "application/json", ...key && { authorization: `Bearer ${key}` } }, body: JSON.stringify({ to, subject, text }),
  });
  if (!response.ok) throw new Error(`An email could not be sent: MAIL_URL answered ${response.status}.`);
}
