export type Mail = { to: string; subject: string; text: string };

/** Set this to true once `sendMail` sends real email. The pages then stop pointing at the terminal. */
export const mailIsOn = false;

/** Email is off: every message is printed in the terminal. Call your mail provider here instead. */
export async function sendMail({ to, subject, text }: Mail) {
  console.log(`\nEmail to ${to}\n${subject}\n${text}\n`);
}
