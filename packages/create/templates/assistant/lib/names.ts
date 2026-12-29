/** People in words, such as "Tao Hub, Rio Chain and 5 others". `also` stands behind them. */
export function namesOf(people: { name: string }[], most = 3, also: { name: string }[] = []) {
  const names = people.map(({ name }) => name);
  // "1 other" is not shorter than a name.
  const few = names.length > most + 1 ? [...names.slice(0, most), `${names.length - most} others`] : names;
  return new Intl.ListFormat("en").format([...few, ...also.map(({ name }) => name)]);
}
