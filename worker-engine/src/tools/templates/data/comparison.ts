/**
 * Comparison table template block for landing pages.
 */

import type { TemplateBlock } from "./hero.ts";

export const comparisonTemplate: TemplateBlock = {
  id: "comparison-001",
  name: "Comparison Table",
  category: "comparison",
  description:
    "Side-by-side feature comparison table with checkmarks. Ideal for comparing plans, products, or before/after scenarios.",
  tags: ["comparison", "table", "versus", "features"],
  html: `<section class="bg-white py-24 sm:py-32">
  <div class="mx-auto max-w-7xl px-6 lg:px-8">
    <div class="mx-auto max-w-2xl text-center">
      <h2 class="text-3xl font-bold tracking-tight text-gray-900 sm:text-4xl">{{section_title}}</h2>
      <p class="mt-6 text-lg leading-8 text-gray-600">{{section_description}}</p>
    </div>
    <div class="mx-auto mt-16 max-w-4xl overflow-hidden rounded-2xl ring-1 ring-gray-200">
      <table class="w-full text-left">
        <thead class="bg-gray-50">
          <tr>
            <th class="px-6 py-4 text-sm font-semibold text-gray-900">Feature</th>
            <th class="px-6 py-4 text-center text-sm font-semibold text-gray-900">{{column_1}}</th>
            <th class="px-6 py-4 text-center text-sm font-semibold text-indigo-600">{{column_2}}</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-gray-200">
          <tr><td class="px-6 py-4 text-sm text-gray-700">{{feature_1}}</td><td class="px-6 py-4 text-center text-gray-400">{{col1_feat1}}</td><td class="px-6 py-4 text-center text-indigo-600">{{col2_feat1}}</td></tr>
          <tr><td class="px-6 py-4 text-sm text-gray-700">{{feature_2}}</td><td class="px-6 py-4 text-center text-gray-400">{{col1_feat2}}</td><td class="px-6 py-4 text-center text-indigo-600">{{col2_feat2}}</td></tr>
          <tr><td class="px-6 py-4 text-sm text-gray-700">{{feature_3}}</td><td class="px-6 py-4 text-center text-gray-400">{{col1_feat3}}</td><td class="px-6 py-4 text-center text-indigo-600">{{col2_feat3}}</td></tr>
          <tr><td class="px-6 py-4 text-sm text-gray-700">{{feature_4}}</td><td class="px-6 py-4 text-center text-gray-400">{{col1_feat4}}</td><td class="px-6 py-4 text-center text-indigo-600">{{col2_feat4}}</td></tr>
        </tbody>
      </table>
    </div>
  </div>
</section>`,
};
