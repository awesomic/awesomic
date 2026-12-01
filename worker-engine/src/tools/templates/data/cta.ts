/**
 * Call-to-Action section template block for landing pages.
 */

import type { TemplateBlock } from "./hero.ts";

export const ctaTemplate: TemplateBlock = {
  id: "cta-001",
  name: "Call to Action",
  category: "cta",
  description:
    "Full-width CTA section with heading, description, and two action buttons. Drives conversion with a compelling call to action.",
  tags: ["cta", "conversion", "action", "signup"],
  html: `<section class="bg-indigo-600 py-16 sm:py-24">
  <div class="mx-auto max-w-7xl px-6 lg:px-8">
    <div class="mx-auto max-w-2xl text-center">
      <h2 class="text-3xl font-bold tracking-tight text-white sm:text-4xl">
        {{cta_headline}}
      </h2>
      <p class="mx-auto mt-6 max-w-xl text-lg leading-8 text-indigo-100">
        {{cta_description}}
      </p>
      <div class="mt-10 flex items-center justify-center gap-x-6">
        <a href="{{primary_url}}" class="rounded-xl bg-white px-6 py-3 text-sm font-semibold text-indigo-600 shadow-lg hover:bg-indigo-50 transition-all duration-200">
          {{primary_button_text}}
        </a>
        <a href="{{secondary_url}}" class="text-sm font-semibold leading-6 text-white hover:text-indigo-100 transition-colors">
          {{secondary_button_text}} <span aria-hidden="true">&rarr;</span>
        </a>
      </div>
    </div>
  </div>
</section>`,
};
