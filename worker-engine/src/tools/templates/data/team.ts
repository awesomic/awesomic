/**
 * Team section template block for landing pages.
 */

import type { TemplateBlock } from "./hero.ts";

export const teamTemplate: TemplateBlock = {
  id: "team-001",
  name: "Team Grid",
  category: "team",
  description:
    "Team members grid with photos, names, roles, and social links. Three-column layout with rounded avatars.",
  tags: ["team", "people", "about", "staff"],
  html: `<section class="bg-white py-24 sm:py-32">
  <div class="mx-auto max-w-7xl px-6 lg:px-8">
    <div class="mx-auto max-w-2xl text-center">
      <h2 class="text-3xl font-bold tracking-tight text-gray-900 sm:text-4xl">{{section_title}}</h2>
      <p class="mt-6 text-lg leading-8 text-gray-600">{{section_description}}</p>
    </div>
    <ul role="list" class="mx-auto mt-20 grid max-w-2xl grid-cols-1 gap-x-8 gap-y-16 sm:grid-cols-2 lg:mx-0 lg:max-w-none lg:grid-cols-3">
      <li>
        <img class="mx-auto h-24 w-24 rounded-full object-cover" src="{{member_1_photo}}" alt="{{member_1_name}}">
        <h3 class="mt-6 text-base font-semibold leading-7 tracking-tight text-gray-900 text-center">{{member_1_name}}</h3>
        <p class="text-sm leading-6 text-indigo-600 text-center">{{member_1_role}}</p>
      </li>
      <li>
        <img class="mx-auto h-24 w-24 rounded-full object-cover" src="{{member_2_photo}}" alt="{{member_2_name}}">
        <h3 class="mt-6 text-base font-semibold leading-7 tracking-tight text-gray-900 text-center">{{member_2_name}}</h3>
        <p class="text-sm leading-6 text-indigo-600 text-center">{{member_2_role}}</p>
      </li>
      <li>
        <img class="mx-auto h-24 w-24 rounded-full object-cover" src="{{member_3_photo}}" alt="{{member_3_name}}">
        <h3 class="mt-6 text-base font-semibold leading-7 tracking-tight text-gray-900 text-center">{{member_3_name}}</h3>
        <p class="text-sm leading-6 text-indigo-600 text-center">{{member_3_role}}</p>
      </li>
    </ul>
  </div>
</section>`,
};
