/**
 * Testimonials section template block for landing pages.
 */

import type { TemplateBlock } from "./hero.ts";

export const testimonialsTemplate: TemplateBlock = {
  id: "testimonials-001",
  name: "Testimonials Section",
  category: "testimonials",
  description:
    "Three-column testimonial cards with avatar, quote text, author name, and role. Builds social proof and trust.",
  tags: ["testimonials", "reviews", "social-proof", "quotes"],
  html: `<section class="bg-gray-50 py-24 sm:py-32">
  <div class="mx-auto max-w-7xl px-6 lg:px-8">
    <div class="mx-auto max-w-xl text-center">
      <h2 class="text-lg font-semibold leading-8 tracking-tight text-indigo-600">{{section_label}}</h2>
      <p class="mt-2 text-3xl font-bold tracking-tight text-gray-900 sm:text-4xl">
        {{section_title}}
      </p>
    </div>
    <div class="mx-auto mt-16 flow-root max-w-2xl sm:mt-20 lg:mx-0 lg:max-w-none">
      <div class="grid grid-cols-1 gap-8 sm:grid-cols-2 lg:grid-cols-3">
        <div class="rounded-2xl bg-white p-8 shadow-sm ring-1 ring-gray-200">
          <blockquote class="text-gray-700">
            <p>"{{testimonial_1_text}}"</p>
          </blockquote>
          <div class="mt-6 flex items-center gap-x-4">
            <img class="h-10 w-10 rounded-full bg-gray-100" src="{{testimonial_1_avatar}}" alt="" />
            <div>
              <div class="font-semibold text-gray-900">{{testimonial_1_name}}</div>
              <div class="text-sm leading-6 text-gray-500">{{testimonial_1_role}}</div>
            </div>
          </div>
        </div>
        <div class="rounded-2xl bg-white p-8 shadow-sm ring-1 ring-gray-200">
          <blockquote class="text-gray-700">
            <p>"{{testimonial_2_text}}"</p>
          </blockquote>
          <div class="mt-6 flex items-center gap-x-4">
            <img class="h-10 w-10 rounded-full bg-gray-100" src="{{testimonial_2_avatar}}" alt="" />
            <div>
              <div class="font-semibold text-gray-900">{{testimonial_2_name}}</div>
              <div class="text-sm leading-6 text-gray-500">{{testimonial_2_role}}</div>
            </div>
          </div>
        </div>
        <div class="rounded-2xl bg-white p-8 shadow-sm ring-1 ring-gray-200">
          <blockquote class="text-gray-700">
            <p>"{{testimonial_3_text}}"</p>
          </blockquote>
          <div class="mt-6 flex items-center gap-x-4">
            <img class="h-10 w-10 rounded-full bg-gray-100" src="{{testimonial_3_avatar}}" alt="" />
            <div>
              <div class="font-semibold text-gray-900">{{testimonial_3_name}}</div>
              <div class="text-sm leading-6 text-gray-500">{{testimonial_3_role}}</div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</section>`,
};
