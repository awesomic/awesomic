/**
 * Hero section template block for landing pages.
 */

export interface TemplateBlock {
  id: string;
  name: string;
  category: string;
  description: string;
  tags: string[];
  html: string;
}

export const heroTemplate: TemplateBlock = {
  id: "hero-001",
  name: "Hero Section",
  category: "hero",
  description:
    "Full-width hero section with headline, subheadline, CTA button, and background gradient. Suitable for landing page top sections.",
  tags: ["hero", "header", "cta", "landing-page"],
  html: `<section class="relative overflow-hidden bg-gradient-to-br from-indigo-600 via-purple-600 to-pink-500 py-24 sm:py-32">
  <div class="absolute inset-0 bg-[url('/grid.svg')] bg-center opacity-20"></div>
  <div class="relative mx-auto max-w-7xl px-6 lg:px-8">
    <div class="mx-auto max-w-2xl text-center">
      <h1 class="text-4xl font-bold tracking-tight text-white sm:text-6xl">
        {{headline}}
      </h1>
      <p class="mt-6 text-lg leading-8 text-indigo-100">
        {{subheadline}}
      </p>
      <div class="mt-10 flex items-center justify-center gap-x-6">
        <a href="{{cta_url}}" class="rounded-xl bg-white px-6 py-3 text-sm font-semibold text-indigo-600 shadow-lg hover:bg-indigo-50 transition-all duration-200">
          {{cta_text}}
        </a>
        <a href="{{secondary_url}}" class="text-sm font-semibold leading-6 text-white hover:text-indigo-100 transition-colors">
          Learn more <span aria-hidden="true">&rarr;</span>
        </a>
      </div>
    </div>
  </div>
</section>`,
};
