/**
 * The address of one of this app's routes, for LittleDB. `APP_URL` can end in a path of its own: while the app runs on
 * your computer, it is an address at LittleDB that `npm start` answers.
 */
export function inApp(route: string) {
  return (process.env.APP_URL ?? "http://127.0.0.1:3000").replace(/\/+$/u, "") + route;
}
