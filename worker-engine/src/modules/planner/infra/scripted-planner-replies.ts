/**
 * The scripted planner's replies, one believable flow per persona (#4877–#4884),
 * for LOCAL DEVELOPMENT ONLY (see `scripted-planner-model.ts`, which picks one
 * by the request's words). The rules still run on every reply.
 */

import { PICK_FOR_ME_LABEL } from "@/shared/types/brief-plan.ts";
import type { CandidateQuestion } from "../domain/rules.ts";
import type { PlannerReply } from "./planner-reply.ts";

export function question(topic: string, header: string, text: string, options: string[]): CandidateQuestion {
  return { topic, header, text, options, recommended: 0 };
}

export const LANDING: PlannerReply = {
  intent: "A landing page for the person's business.",
  category: "landing_page",
  taskType: "landing_page",
  complete: false,
  plan: [
    "Draft the copy for each section from your goal and audience",
    "Design the page in your chosen style, desktop and mobile",
    "Build it as a live page you can preview and edit",
    "Check it in a real browser before handing it over",
  ],
  questions: [
    // Listed out of order on purpose: the rules ask the client basics first.
    question("goal", "Goal", "What should a visitor do on this page?", [
      "Book a call",
      "Sign up or start a trial",
      "Buy a product",
      "Learn about us",
    ]),
    question("name", "Name", "What's your company, business or idea called?", []),
    question("website", "Website", "Do you have a website? I'll grab your logo and colours from it.", []),
    question(
      "about_business",
      "About",
      "Tell us a bit more about it. The more we know, the more it'll feel like yours.",
      [],
    ),
    question("reference", "References", "Do you have sites or a style you like?", [
      "Clean and minimal",
      "Bold and colorful",
      "Use my brand",
    ]),
  ],
};

export const LOGO: PlannerReply = {
  intent: "A logo for the person's business, warm and handmade.",
  category: "logo_identity",
  taskType: "brand_kit",
  complete: false,
  plan: [
    "Sketch three directions in warm tones with a handmade feel",
    "Refine the strongest one into a full mark and an icon",
    "Export the logo plus a one-page brand sheet",
  ],
  questions: [
    question("name", "Name", "What's your company, business or idea called?", []),
    question(
      "about_business",
      "About",
      "Tell us a bit more about it. The more we know, the more it'll feel like yours.",
      [],
    ),
    question("personality", "Personality", "Which three words should the logo feel like?", [
      "Warm, handmade, local",
      "Modern, clean, confident",
      "Playful, bright, friendly",
    ]),
    question("colors", "Colours", "Any colours you'd like to use or avoid?", [
      `${PICK_FOR_ME_LABEL}: wheat #E8C07D, cocoa #6B4226, cream #FFF6E5`,
      "Warm and earthy",
      "Black and white",
    ]),
  ],
};

export const EMAIL: PlannerReply = {
  intent: "A cold email offering the person's services.",
  category: "copywriting",
  taskType: "copy",
  complete: false,
  plan: [
    "Draft the email in your tone, built around one clear offer",
    "Write two subject lines to test",
    "Add a short follow-up for three days later",
  ],
  questions: [
    question("content", "Your offer", "What should the email offer?", [
      "Design for marketing materials",
      "A website or booking page",
      "Social media content",
    ]),
    question("tone", "Tone", "How should it sound?", ["Friendly and short", "Formal", "Direct"]),
  ],
};

export const COMPLETE: PlannerReply = {
  intent: "Everything needed is in the request.",
  category: "presentation",
  taskType: "deck",
  complete: true,
  plan: [
    "Lay out the slides in the order you gave",
    "Write them from your numbers, nothing invented",
    "Design them in the style you asked for",
    "Export to PDF and PPTX",
  ],
  questions: [],
};

/**
 * A follow-up after "I don't have a website yet" (#4879): the flow's own reading
 * and plan, now asking the colours with the studio's palette for it first.
 */
export function pickForMe(flow: PlannerReply, palette: string): PlannerReply {
  return {
    ...flow,
    complete: false,
    questions: [
      question("colors", "Colours", "No website yet: any colours you'd like to use or avoid?", [
        `${PICK_FOR_ME_LABEL}: ${palette}`,
        "Warm and earthy",
        "Black and white",
      ]),
    ],
  };
}

/** A blog post (#4884): after the name and the business, the copywriter's goal, voice, length and keywords. */
export const BLOG: PlannerReply = {
  intent: "A blog post for the person's business.",
  category: "copywriting",
  taskType: "copy",
  complete: false,
  plan: [
    "Outline the post around one clear goal",
    "Write it in your voice, at the length you chose",
    "Work the keywords into the headings and the first lines",
  ],
  questions: [
    question("name", "Name", "What's your company, business or idea called?", []),
    question(
      "about_business",
      "About",
      "Tell us a bit more about it. The more we know, the more it'll feel like yours.",
      [],
    ),
    question("goal", "Goal", "What should the post do for you?", [
      "Bring in customers",
      "Build trust",
      "Rank in search",
    ]),
    question("tone", "Tone", "Which voice?", ["Friendly and plain", "Expert", "Playful"]),
    question("copy_length", "Length", "How long?", ["About 600 words", "About 1,200 words", "Long-form, 2,000+"]),
    question("keywords", "Keywords", "Any keywords to rank for?", ["Research them for me", "I'll send my list"]),
  ],
};

/** A personal text (#4884): the occasion, the voice and the length; a personal text asks none of the basics. */
export const PERSONAL: PlannerReply = {
  intent: "A personal message for the occasion the person named.",
  category: "copywriting",
  taskType: "copy",
  complete: false,
  plan: ["Write it around the moment and the person", "Keep it in the voice you chose", "Give you two versions"],
  questions: [
    question("content", "Occasion", "What's the occasion, and who is it for?", [
      "A birthday, for family",
      "A wedding, for friends",
      "A thank-you, for a colleague",
    ]),
    question("tone", "Tone", "How should it feel?", ["Warm and heartfelt", "Funny", "Short and sweet"]),
    question("copy_length", "Length", "How long?", ["A few lines", "A short card", "A longer letter"]),
  ],
};

export const GRAPHIC: PlannerReply = {
  intent: "A flyer for the person's event.",
  category: "print_packing",
  taskType: "print",
  complete: false,
  plan: ["Lay out the date, place and offer first", "Design it at print size with bleed", "Export a print-ready PDF"],
  questions: [
    question("name", "Name", "What's your company, business or idea called?", []),
    question("website", "Website", "Do you have a website? I'll grab your logo and colours from it.", []),
    question("goal", "Goal", "What should people do after reading it?", [
      "Come on the day",
      "Sign up first",
      "Call us",
    ]),
    question("medium", "Print or digital", "Will it be printed, shared online, or both?", [
      "Printed",
      "Online only",
      "Both",
    ]),
    question("size", "Size", "Which size?", ["A5 flyer", "A4 poster", "Instagram post 1080x1080"]),
  ],
};

export const ILLUSTRATION: PlannerReply = {
  intent: "A custom illustration for the person's business.",
  category: "custom_illustration",
  taskType: "image",
  complete: false,
  plan: ["Sketch the character in two poses", "Colour it in the chosen style", "Export it for each use"],
  questions: [
    question("name", "Name", "What's your company, business or idea called?", []),
    question("subject", "Subject", "Who or what should it show?", ["A friendly robot", "An animal", "A kid coding"]),
    question("usage", "Where it's used", "Where will it be used most?", ["Website", "Social media", "Print"]),
    question("style", "Style", "Which style?", ["Flat 2D", "3D", "Hand-drawn"]),
  ],
};

export const MOTION: PlannerReply = {
  intent: "A short video for the person's business.",
  category: "video_production",
  taskType: "video",
  complete: false,
  plan: ["Write a 3-scene script", "Animate it in the chosen format", "Add music and export"],
  questions: [
    question("name", "Name", "What's your company, business or idea called?", []),
    question("placement", "Where it's shown", "Where will it play?", ["Instagram Reels", "YouTube", "Website hero"]),
    question("length", "Length", "How long?", ["15 seconds", "30 seconds", "60 seconds"]),
    question("audio", "Sound", "Voiceover and music?", ["Music only", "Voiceover and music", "No sound"]),
  ],
};

export const NO_CODE: PlannerReply = {
  intent: "A site built in a no-code tool from the person's design.",
  category: "webflow",
  taskType: "site_build",
  complete: false,
  plan: ["Build the pages from the design", "Wire the forms and integrations", "Connect the domain and publish"],
  questions: [
    question("design_file", "Design", "Where is the design? Paste the Figma link.", [
      "I'll share the file later",
      "No design yet: design it too",
    ]),
    question("languages", "Languages", "One language or more?", ["One language", "Two languages", "More"]),
    question("integrations", "Integrations", "Anything to connect?", [
      "Booking (Calendly)",
      "Newsletter signup",
      "None",
    ]),
    question("cms", "Content editing", "Who edits the content after launch?", [
      "We do, in the CMS",
      "The studio",
      "Nobody",
    ]),
  ],
};
