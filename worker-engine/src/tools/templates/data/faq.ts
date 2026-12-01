/**
 * FAQ section template block for landing pages.
 */

import type { TemplateBlock } from "./hero.ts";

export const faqTemplate: TemplateBlock = {
  id: "faq-001",
  name: "FAQ Accordion",
  category: "faq",
  description:
    "Frequently asked questions section with expandable Q&A pairs using details/summary elements. No JavaScript required.",
  tags: ["faq", "questions", "answers", "support"],
  html: `<section class="bg-white py-24 sm:py-32">
  <div class="mx-auto max-w-7xl px-6 lg:px-8">
    <div class="mx-auto max-w-2xl text-center">
      <h2 class="text-3xl font-bold tracking-tight text-gray-900 sm:text-4xl">{{section_title}}</h2>
      <p class="mt-6 text-lg leading-8 text-gray-600">{{section_description}}</p>
    </div>
    <div class="mx-auto mt-16 max-w-3xl divide-y divide-gray-200">
      <details class="group py-6">
        <summary class="flex cursor-pointer items-center justify-between text-lg font-semibold text-gray-900">
          {{question_1}}
          <span class="ml-6 text-indigo-600 group-open:rotate-45 transition-transform">+</span>
        </summary>
        <p class="mt-4 text-base leading-7 text-gray-600">{{answer_1}}</p>
      </details>
      <details class="group py-6">
        <summary class="flex cursor-pointer items-center justify-between text-lg font-semibold text-gray-900">
          {{question_2}}
          <span class="ml-6 text-indigo-600 group-open:rotate-45 transition-transform">+</span>
        </summary>
        <p class="mt-4 text-base leading-7 text-gray-600">{{answer_2}}</p>
      </details>
      <details class="group py-6">
        <summary class="flex cursor-pointer items-center justify-between text-lg font-semibold text-gray-900">
          {{question_3}}
          <span class="ml-6 text-indigo-600 group-open:rotate-45 transition-transform">+</span>
        </summary>
        <p class="mt-4 text-base leading-7 text-gray-600">{{answer_3}}</p>
      </details>
      <details class="group py-6">
        <summary class="flex cursor-pointer items-center justify-between text-lg font-semibold text-gray-900">
          {{question_4}}
          <span class="ml-6 text-indigo-600 group-open:rotate-45 transition-transform">+</span>
        </summary>
        <p class="mt-4 text-base leading-7 text-gray-600">{{answer_4}}</p>
      </details>
    </div>
  </div>
</section>`,
};
