---
capability_id: publish-sites
template_kind: how-to
---
## Outcome

Make eligible HTML available on a Studio site and recognize whether the link is
reserved, current, or waiting for another publish.

## Steps

1. Open project **Settings** -> **Publishing** and read the **Live link** message.
   Studio may automatically publish a generated main-page HTML file after it is
   saved to the project. That means `index.html` or an HTML file shown at the top
   level of project files. The target is the Studio-provided managed free site.
   **Ready to share** means the automatic publish is
   current; a reserved link still needs **Publish**, and **You have unpublished
   changes** means another publish may be needed.
2. To publish manually from an HTML preview, open **Publish preview**. To publish
   from project settings, open **Settings** and choose **Publishing**.
3. For a framework build, ask the Studio agent to publish its complete output
   folder as the publish root, for example `out`, `dist`, or `build`. The folder
   must contain `index.html`; every file below the folder is published as-is.
4. When prompted, choose the website, source HTML, existing or new page, and
   **Path**. The path is the page URL portion after the site address and begins
   with `/`, for example `/verify-full`. The available selections depend on the
   project and the entry point.
5. Choose **Publish** and wait for the success state before treating the link as
   live.
6. Read the live-link message. A reserved link still needs a publish, **Ready to
   share** is current, and **You have unpublished changes** means the selected
   content needs another publish when the automatic path does not apply.

## Expected result

A successful publish makes the selected page available at the active Studio link.
Later changes can move the site into the unpublished-changes state until another
publish.

## Recovery

If websites or files are loading, wait for those lists to settle. **No website yet**
and **No HTML files are available for publishing yet** are distinct empty states.
Use **Retry** when the website list reports a load failure. For a file, page, or
publish error, keep the current selection and correct the message shown by Studio.
If **Publish** is unavailable, confirm edit access to the project and the target
selections.
A reserved link is not a failed live page; publish content before opening or
sharing it.

## Caveats

A local HTML preview is not a live site. Conditional automatic publishing, manual
publish or republish, a reserved free link, current content, and unpublished
changes are different states.

## Last verified

2026-10-24
