/**
 * Portfolio/showcase section template block for landing pages.
 */

import type { TemplateBlock } from "./hero.ts";

export const portfolioTemplate: TemplateBlock = {
  id: "portfolio-001",
  name: "Portfolio Gallery",
  category: "portfolio",
  description:
    "Image gallery grid for showcasing work, projects, or case studies. Three-column masonry-style layout with hover overlay.",
  tags: ["portfolio", "gallery", "showcase", "work", "projects"],
  html: `<section class="bg-gray-50 py-24 sm:py-32">
  <div class="mx-auto max-w-7xl px-6 lg:px-8">
    <div class="mx-auto max-w-2xl text-center">
      <h2 class="text-3xl font-bold tracking-tight text-gray-900 sm:text-4xl">{{section_title}}</h2>
      <p class="mt-6 text-lg leading-8 text-gray-600">{{section_description}}</p>
    </div>
    <div class="mx-auto mt-16 grid max-w-2xl grid-cols-1 gap-8 sm:grid-cols-2 lg:mx-0 lg:max-w-none lg:grid-cols-3">
      <div class="group relative overflow-hidden rounded-2xl">
        <img src="{{project_1_image}}" alt="{{project_1_title}}" class="aspect-[3/2] w-full object-cover transition-transform duration-300 group-hover:scale-105">
        <div class="absolute inset-0 bg-gradient-to-t from-gray-900/80 to-transparent flex items-end p-6">
          <div>
            <h3 class="text-lg font-semibold text-white">{{project_1_title}}</h3>
            <p class="mt-1 text-sm text-gray-300">{{project_1_category}}</p>
          </div>
        </div>
      </div>
      <div class="group relative overflow-hidden rounded-2xl">
        <img src="{{project_2_image}}" alt="{{project_2_title}}" class="aspect-[3/2] w-full object-cover transition-transform duration-300 group-hover:scale-105">
        <div class="absolute inset-0 bg-gradient-to-t from-gray-900/80 to-transparent flex items-end p-6">
          <div>
            <h3 class="text-lg font-semibold text-white">{{project_2_title}}</h3>
            <p class="mt-1 text-sm text-gray-300">{{project_2_category}}</p>
          </div>
        </div>
      </div>
      <div class="group relative overflow-hidden rounded-2xl">
        <img src="{{project_3_image}}" alt="{{project_3_title}}" class="aspect-[3/2] w-full object-cover transition-transform duration-300 group-hover:scale-105">
        <div class="absolute inset-0 bg-gradient-to-t from-gray-900/80 to-transparent flex items-end p-6">
          <div>
            <h3 class="text-lg font-semibold text-white">{{project_3_title}}</h3>
            <p class="mt-1 text-sm text-gray-300">{{project_3_category}}</p>
          </div>
        </div>
      </div>
    </div>
  </div>
</section>`,
};
