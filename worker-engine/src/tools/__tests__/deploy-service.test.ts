/**
 * Tests for the deploy service module.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  type DeployServiceConfig,
  defaultDeployServiceConfig,
  deployPreview,
  getDeployStatus,
  pageSlugToFilename,
} from "../deploy/deploy-service.ts";

const TEST_ARTIFACTS_DIR = join(import.meta.dir, "..", "..", "..", "artifacts", "test-deploys");

const testConfig: DeployServiceConfig = {
  artifactsDir: TEST_ARTIFACTS_DIR,
  baseUrl: "http://localhost:3000/preview",
};

describe("deploy-service", () => {
  beforeEach(() => {
    mkdirSync(TEST_ARTIFACTS_DIR, { recursive: true });
  });

  afterEach(() => {
    try {
      rmSync(TEST_ARTIFACTS_DIR, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  describe("deployPreview", () => {
    test("default config writes under SOMIC_TASK_CWD when provided by the MCP runtime", () => {
      const config = defaultDeployServiceConfig({ SOMIC_TASK_CWD: "/tmp/somic-task" }, "/worker-engine");

      expect(config.artifactsDir).toBe(join("/tmp/somic-task", "artifacts", "deploys"));
      expect(config.workspaceDir).toBe("/tmp/somic-task");
      expect(config.baseUrl).toBe("file://");
    });

    test("deploys HTML and returns result with deploy_id and URL", async () => {
      const html = "<html><body><h1>Test</h1></body></html>";
      const result = await deployPreview(html, testConfig);

      expect(result.deploy_id).toBeDefined();
      expect(result.deploy_id).toMatch(/^deploy-/);
      expect(result.url).toBeDefined();
      expect(result.url).toContain(result.deploy_id);
      expect(result.url).toContain("index.html");
      expect(result.path).toBeDefined();
      expect(result.workspace_path).toBeNull();
      expect(result.created_at).toBeDefined();
    });

    test("writes HTML file to disk", async () => {
      const html = "<html><body><h1>Deployed!</h1></body></html>";
      const result = await deployPreview(html, testConfig);

      const file = Bun.file(result.path);
      const exists = await file.exists();
      expect(exists).toBe(true);

      const content = await file.text();
      expect(content).toBe(html);
    });

    test("mirrors deployed page into workspace root when configured for agent sync", async () => {
      const html = "<html><body><h1>Published workspace page</h1></body></html>";
      const workspaceDir = join(TEST_ARTIFACTS_DIR, "workspace");
      const result = await deployPreview(html, { ...testConfig, workspaceDir }, "index");

      expect(result.workspace_path).toBe(join(workspaceDir, "index.html"));
      expect(await Bun.file(result.path).text()).toBe(html);
      expect(await Bun.file(result.workspace_path ?? "").text()).toBe(html);
    });

    test("mirrors referenced images into the deploy dir so the page renders (P1)", async () => {
      const workspaceDir = join(TEST_ARTIFACTS_DIR, "ws-assets");
      mkdirSync(join(workspaceDir, "images"), { recursive: true });
      await Bun.write(join(workspaceDir, "images", "hero.png"), "HEROBYTES");

      const html = '<html><body><img src="images/hero.png"></body></html>';
      const result = await deployPreview(html, { ...testConfig, workspaceDir }, "index");

      expect(result.assets_copied).toEqual(["images/hero.png"]);
      const deployDir = join(result.path, "..");
      expect(await Bun.file(join(deployDir, "images", "hero.png")).text()).toBe("HEROBYTES");
    });

    test("assets_copied is empty when no workspace dir is configured", async () => {
      const html = '<html><body><img src="images/hero.png"></body></html>';
      const result = await deployPreview(html, testConfig);
      expect(result.assets_copied).toEqual([]);
    });

    test("generates unique deploy IDs", async () => {
      const html = "<html><body>Test</body></html>";
      const result1 = await deployPreview(html, testConfig);
      const result2 = await deployPreview(html, testConfig);

      expect(result1.deploy_id).not.toBe(result2.deploy_id);
    });

    test("throws on empty HTML", async () => {
      await expect(deployPreview("", testConfig)).rejects.toThrow("HTML code cannot be empty");
    });

    test("throws on whitespace-only HTML", async () => {
      await expect(deployPreview("   ", testConfig)).rejects.toThrow("HTML code cannot be empty");
    });

    test("uses custom base URL in returned URL", async () => {
      const html = "<html><body>Test</body></html>";
      const result = await deployPreview(html, testConfig);

      expect(result.url).toStartWith("http://localhost:3000/preview/");
    });

    test("uses file:// URL with default config", async () => {
      const defaultConfig: DeployServiceConfig = {
        artifactsDir: TEST_ARTIFACTS_DIR,
        baseUrl: "file://",
      };
      const html = "<html><body>Test</body></html>";
      const result = await deployPreview(html, defaultConfig);

      expect(result.url).toStartWith("file://");
    });
  });

  describe("getDeployStatus", () => {
    test("returns exists=true for deployed content", async () => {
      const html = "<html><body>Exists</body></html>";
      const deploy = await deployPreview(html, testConfig);

      const status = await getDeployStatus(deploy.deploy_id, testConfig);
      expect(status.exists).toBe(true);
      expect(status.deploy_id).toBe(deploy.deploy_id);
      expect(status.url).toBeDefined();
      expect(status.path).toBeDefined();
    });

    test("returns exists=false for unknown deploy", async () => {
      const status = await getDeployStatus("deploy-nonexistent-abc123", testConfig);
      expect(status.exists).toBe(false);
      expect(status.deploy_id).toBe("deploy-nonexistent-abc123");
      expect(status.url).toBeNull();
      expect(status.path).toBeNull();
    });

    test("throws on empty deploy ID", async () => {
      await expect(getDeployStatus("", testConfig)).rejects.toThrow("Deploy ID cannot be empty");
    });
  });

  describe("multi-page support", () => {
    test("pageSlugToFilename maps known slugs to .html filenames", () => {
      expect(pageSlugToFilename("index")).toBe("index.html");
      expect(pageSlugToFilename("about")).toBe("about.html");
      expect(pageSlugToFilename("contact")).toBe("contact.html");
      expect(pageSlugToFilename("pricing")).toBe("pricing.html");
    });

    test("pageSlugToFilename preserves any well-formed slug (no whitelist)", () => {
      expect(pageSlugToFilename("donate")).toBe("donate.html");
      expect(pageSlugToFilename("our-impact")).toBe("our-impact.html");
      expect(pageSlugToFilename("v2")).toBe("v2.html");
    });

    test("pageSlugToFilename falls back to index.html for malformed slugs", () => {
      expect(pageSlugToFilename("")).toBe("index.html");
      expect(pageSlugToFilename("../evil")).toBe("index.html");
      expect(pageSlugToFilename("Has Space")).toBe("index.html");
      expect(pageSlugToFilename("UPPER")).toBe("index.html");
    });

    test("deployPreview with page_slug=index writes index.html", async () => {
      const html = "<html><body>home</body></html>";
      const result = await deployPreview(html, testConfig, "index");

      expect(result.page_slug).toBe("index");
      expect(result.path.endsWith("index.html")).toBe(true);
      expect(result.url).toContain("index.html");
    });

    test("deployPreview with page_slug=about writes about.html", async () => {
      const html = "<html><body>about page</body></html>";
      const result = await deployPreview(html, testConfig, "about");

      expect(result.page_slug).toBe("about");
      expect(result.path.endsWith("about.html")).toBe(true);
      expect(result.url).toContain("about.html");

      const file = Bun.file(result.path);
      expect(await file.exists()).toBe(true);
      expect(await file.text()).toBe(html);
    });

    test("deployPreview without page_slug defaults to index.html", async () => {
      const html = "<html><body>legacy</body></html>";
      const result = await deployPreview(html, testConfig);

      expect(result.page_slug).toBe("index");
      expect(result.path.endsWith("index.html")).toBe(true);
    });

    test("deployPreview with same deploy folder can contain multiple pages", async () => {
      // This test verifies the scenario where a multi-page site is deployed —
      // each page_slug yields its own deploy ID + folder in the real flow,
      // but the filename is always distinct.
      const indexHtml = "<html>home</html>";
      const aboutHtml = "<html>about</html>";
      const r1 = await deployPreview(indexHtml, testConfig, "index");
      const r2 = await deployPreview(aboutHtml, testConfig, "about");
      expect(r1.deploy_id).not.toBe(r2.deploy_id);
      expect(r1.path.endsWith("index.html")).toBe(true);
      expect(r2.path.endsWith("about.html")).toBe(true);
    });

    test("deployPreview accepts any well-formed slug (e.g. 'donate')", async () => {
      const html = "<html>donate</html>";
      const result = await deployPreview(html, testConfig, "donate");
      expect(result.page_slug).toBe("donate");
      expect(result.path.endsWith("donate.html")).toBe(true);
    });

    test("deployPreview normalizes malformed slug to index", async () => {
      const html = "<html>malformed</html>";
      const result = await deployPreview(html, testConfig, "../evil" as unknown as "about");
      expect(result.page_slug).toBe("index");
      expect(result.path.endsWith("index.html")).toBe(true);
    });

    test("getDeployStatus accepts page_slug", async () => {
      const html = "<html>about page</html>";
      const deploy = await deployPreview(html, testConfig, "about");

      const status = await getDeployStatus(deploy.deploy_id, testConfig, "about");
      expect(status.exists).toBe(true);
      expect(status.page_slug).toBe("about");
      expect(status.path?.endsWith("about.html")).toBe(true);
    });

    test("getDeployStatus returns exists=false for wrong page_slug", async () => {
      const html = "<html>about page</html>";
      const deploy = await deployPreview(html, testConfig, "about");

      // Checking status for a different page that was never deployed
      const status = await getDeployStatus(deploy.deploy_id, testConfig, "pricing");
      expect(status.exists).toBe(false);
      expect(status.page_slug).toBe("pricing");
    });
  });
});
