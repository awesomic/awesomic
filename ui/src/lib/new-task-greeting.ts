type GreetingTime = "any" | "day" | "night";

interface Greeting {
  /** `{name}` always follows ", " so the line still reads naturally when we drop it. */
  line: string;
  /** "day" lines are hidden late at night; "night" lines only show then. */
  time: GreetingTime;
}

export const GREETINGS: readonly [Greeting, ...Greeting[]] = [
  { line: "What’s on your mind today, {name}", time: "any" },
  { line: "Fresh day, fresh ideas, {name}", time: "day" },
  { line: "One good idea can change everything", time: "any" },
  { line: "Let’s turn “maybe” into “wow”", time: "any" },
  { line: "Create first. Overthink later", time: "any" },
  { line: "Let’s make magic happen, {name}", time: "any" },
  { line: "Ready to cook, {name}?", time: "any" },
  { line: "Let’s make it iconic, {name}", time: "any" },
  { line: "Make it bold, {name}", time: "any" },
  { line: "Think big. Start small", time: "any" },
  { line: "Big mood, bigger ideas, {name}", time: "any" },
  { line: "What’s the vibe today, {name}?", time: "any" },
  { line: "Today’s agenda: make cool stuff", time: "day" },
  { line: "Let’s make the first move, {name}", time: "any" },
  { line: "Move fast. Make it matter, {name}", time: "any" },
  { line: "Let’s make it click, {name}", time: "any" },
  { line: "Dream it. Ship it", time: "any" },
  { line: "Night mode, big ideas, {name}", time: "night" },
  { line: "Let’s make it pop, {name}", time: "any" },
  { line: "What’s the plan, {name}?", time: "any" },
  { line: "Let’s give it a shot, {name}", time: "any" },
  { line: "What are we dreaming up, {name}?", time: "any" },
  { line: "Let’s level up, {name}", time: "any" },
  { line: "Got a wild idea, {name}?", time: "any" },
];

function isLateNight(hour: number): boolean {
  return hour >= 22 || hour < 5;
}

function firstNameFrom(name: string | null | undefined): string | null {
  const firstName = name?.trim().split(/\s+/)[0];
  if (!firstName) return null;
  const characters = Array.from(firstName);
  if (characters.length <= 16) return firstName;
  return `${characters.slice(0, 15).join("")}…`;
}

function stableIndex(seed: string, length: number): number {
  let hash = 0;
  for (const character of seed) hash = Math.imul(hash, 31) + character.charCodeAt(0);
  return (hash >>> 0) % length;
}

function fitsTime(greeting: Greeting, night: boolean): boolean {
  return greeting.time === "any" || (greeting.time === "night") === night;
}

export function buildNewTaskGreeting(name: string | null | undefined, now: Date): string {
  const night = isLateNight(now.getHours());
  const firstName = firstNameFrom(name);
  const dayKey = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;
  // Pick from the full list so the day's line holds across 22:00 and 05:00; only a
  // time-gated pick steps forward to the next line that fits the hour.
  const start = stableIndex(`${firstName?.toLowerCase() ?? "friend"}:${dayKey}`, GREETINGS.length);
  let greeting: Greeting = GREETINGS[start] ?? GREETINGS[0];
  for (let offset = 0; offset < GREETINGS.length; offset += 1) {
    const candidate = GREETINGS[(start + offset) % GREETINGS.length];
    if (candidate && fitsTime(candidate, night)) {
      greeting = candidate;
      break;
    }
  }
  return firstName ? greeting.line.replace("{name}", () => firstName) : greeting.line.replace(", {name}", "");
}
