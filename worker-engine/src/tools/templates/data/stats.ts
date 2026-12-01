/**
 * Stats/metrics section template block for landing pages.
 */

import type { TemplateBlock } from "./hero.ts";

export const statsTemplate: TemplateBlock = {
  id: "stats-001",
  name: "Stats Counter",
  category: "stats",
  description:
    "Key metrics section with large numbers and labels in a horizontal row. Great for social proof and impact metrics.",
  tags: ["stats", "metrics", "numbers", "social-proof"],
  html: `<section class="bg-indigo-600 py-24 sm:py-32">
  <div class="mx-auto max-w-7xl px-6 lg:px-8">
    <div class="mx-auto max-w-2xl text-center">
      <h2 class="text-3xl font-bold tracking-tight text-white sm:text-4xl">{{section_title}}</h2>
      <p class="mt-6 text-lg leading-8 text-indigo-200">{{section_description}}</p>
    </div>
    <dl class="mx-auto mt-16 grid max-w-2xl grid-cols-1 gap-x-8 gap-y-10 text-white sm:mt-20 sm:grid-cols-2 sm:gap-y-16 lg:mx-0 lg:max-w-none lg:grid-cols-4">
      <div class="flex flex-col gap-y-3 border-l border-white/20 pl-6">
        <dt class="text-sm leading-6 text-indigo-200">{{stat_1_label}}</dt>
        <dd class="order-first text-3xl font-semibold tracking-tight">{{stat_1_value}}</dd>
      </div>
      <div class="flex flex-col gap-y-3 border-l border-white/20 pl-6">
        <dt class="text-sm leading-6 text-indigo-200">{{stat_2_label}}</dt>
        <dd class="order-first text-3xl font-semibold tracking-tight">{{stat_2_value}}</dd>
      </div>
      <div class="flex flex-col gap-y-3 border-l border-white/20 pl-6">
        <dt class="text-sm leading-6 text-indigo-200">{{stat_3_label}}</dt>
        <dd class="order-first text-3xl font-semibold tracking-tight">{{stat_3_value}}</dd>
      </div>
      <div class="flex flex-col gap-y-3 border-l border-white/20 pl-6">
        <dt class="text-sm leading-6 text-indigo-200">{{stat_4_label}}</dt>
        <dd class="order-first text-3xl font-semibold tracking-tight">{{stat_4_value}}</dd>
      </div>
    </dl>
  </div>
</section>`,
};
