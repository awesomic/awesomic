/**
 * Pricing section template block for landing pages.
 */

import type { TemplateBlock } from "./hero.ts";

export const pricingTemplate: TemplateBlock = {
  id: "pricing-001",
  name: "Pricing Table",
  category: "pricing",
  description:
    "Three-tier pricing table with highlighted recommended plan, feature lists, and CTA buttons. Suitable for SaaS and subscription products.",
  tags: ["pricing", "plans", "subscription", "tiers"],
  html: `<section class="bg-gray-50 py-24 sm:py-32">
  <div class="mx-auto max-w-7xl px-6 lg:px-8">
    <div class="mx-auto max-w-2xl text-center">
      <h2 class="text-3xl font-bold tracking-tight text-gray-900 sm:text-4xl">{{section_title}}</h2>
      <p class="mt-6 text-lg leading-8 text-gray-600">{{section_description}}</p>
    </div>
    <div class="mx-auto mt-16 grid max-w-lg grid-cols-1 gap-y-6 sm:mt-20 lg:max-w-none lg:grid-cols-3 lg:gap-x-8">
      <div class="flex flex-col rounded-3xl bg-white p-8 ring-1 ring-gray-200 xl:p-10">
        <h3 class="text-lg font-semibold leading-8 text-gray-900">{{plan_1_name}}</h3>
        <p class="mt-4 text-sm leading-6 text-gray-600">{{plan_1_description}}</p>
        <p class="mt-6 flex items-baseline gap-x-1">
          <span class="text-4xl font-bold tracking-tight text-gray-900">{{plan_1_price}}</span>
          <span class="text-sm font-semibold leading-6 text-gray-600">/month</span>
        </p>
        <a href="{{plan_1_url}}" class="mt-6 block rounded-md bg-indigo-50 px-3 py-2 text-center text-sm font-semibold leading-6 text-indigo-600 hover:bg-indigo-100">Get started</a>
        <ul role="list" class="mt-8 space-y-3 text-sm leading-6 text-gray-600">
          <li class="flex gap-x-3"><span class="text-indigo-600">&#10003;</span> {{plan_1_feature_1}}</li>
          <li class="flex gap-x-3"><span class="text-indigo-600">&#10003;</span> {{plan_1_feature_2}}</li>
          <li class="flex gap-x-3"><span class="text-indigo-600">&#10003;</span> {{plan_1_feature_3}}</li>
        </ul>
      </div>
      <div class="flex flex-col rounded-3xl bg-indigo-600 p-8 ring-1 ring-indigo-600 xl:p-10">
        <h3 class="text-lg font-semibold leading-8 text-white">{{plan_2_name}}</h3>
        <p class="mt-4 text-sm leading-6 text-indigo-200">{{plan_2_description}}</p>
        <p class="mt-6 flex items-baseline gap-x-1">
          <span class="text-4xl font-bold tracking-tight text-white">{{plan_2_price}}</span>
          <span class="text-sm font-semibold leading-6 text-indigo-200">/month</span>
        </p>
        <a href="{{plan_2_url}}" class="mt-6 block rounded-md bg-white px-3 py-2 text-center text-sm font-semibold leading-6 text-indigo-600 shadow-sm hover:bg-indigo-50">Get started</a>
        <ul role="list" class="mt-8 space-y-3 text-sm leading-6 text-indigo-200">
          <li class="flex gap-x-3"><span class="text-white">&#10003;</span> {{plan_2_feature_1}}</li>
          <li class="flex gap-x-3"><span class="text-white">&#10003;</span> {{plan_2_feature_2}}</li>
          <li class="flex gap-x-3"><span class="text-white">&#10003;</span> {{plan_2_feature_3}}</li>
        </ul>
      </div>
      <div class="flex flex-col rounded-3xl bg-white p-8 ring-1 ring-gray-200 xl:p-10">
        <h3 class="text-lg font-semibold leading-8 text-gray-900">{{plan_3_name}}</h3>
        <p class="mt-4 text-sm leading-6 text-gray-600">{{plan_3_description}}</p>
        <p class="mt-6 flex items-baseline gap-x-1">
          <span class="text-4xl font-bold tracking-tight text-gray-900">{{plan_3_price}}</span>
          <span class="text-sm font-semibold leading-6 text-gray-600">/month</span>
        </p>
        <a href="{{plan_3_url}}" class="mt-6 block rounded-md bg-indigo-50 px-3 py-2 text-center text-sm font-semibold leading-6 text-indigo-600 hover:bg-indigo-100">Get started</a>
        <ul role="list" class="mt-8 space-y-3 text-sm leading-6 text-gray-600">
          <li class="flex gap-x-3"><span class="text-indigo-600">&#10003;</span> {{plan_3_feature_1}}</li>
          <li class="flex gap-x-3"><span class="text-indigo-600">&#10003;</span> {{plan_3_feature_2}}</li>
          <li class="flex gap-x-3"><span class="text-indigo-600">&#10003;</span> {{plan_3_feature_3}}</li>
        </ul>
      </div>
    </div>
  </div>
</section>`,
};
