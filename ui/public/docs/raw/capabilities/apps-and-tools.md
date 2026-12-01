# Apps, tools, and the MCP API

Apps and tools connect Studio tasks to approved external capabilities. Install, permission, and sign-in requirements remain specific to each connection. Your own AI tools, such as VS Code or ChatGPT, can also use Studio through its MCP API from Connect agents.

Canonical URL: /docs/capabilities/apps-and-tools
Product status: shipped
Publication state: reserved

## Prerequisites

- Have permission to connect the external service or tool.

## Product flow

1. Open Explore, choose Apps, and select the app.
2. For a custom app, review each tool's permission, Allowed, Ask first, or Denied.
3. Complete the provider-owned sign-in when required.
4. Use the connected capability from a relevant task.
5. To use Studio from your own AI tool, open Settings, choose Agent, and follow the steps for your tool in Connect agents.

## Outcome

Understand how connected apps and task tools extend Studio without changing their permission boundaries, and how to use Studio from your own AI tools, such as VS Code or ChatGPT, through its MCP API.

## Reference

Each connection has its own installation, access, and sign-in requirements. Open **Explore**, choose **Apps**, and select the app. For a custom app, review each tool's permission: **Allowed**, **Ask first**, or **Denied**. Provider-owned sign-in may require you to finish a secure browser step. Relevant tools then become available to supported tasks.

Studio also works the other way: your own AI tool or code editor can use Studio through its MCP API. MCP (Model Context Protocol) is an open standard that AI tools use to reach outside services, so Studio offers an MCP server rather than a REST API. A connected tool can list your projects, files, and chats, read project files, start chats, and continue them.

To connect a tool, open **Settings** -&gt; **Agent** -&gt; **Connect agents**. Pick your tool from the list, or choose **Any MCP client** for VS Code and other MCP-compatible apps, then follow its steps. Most tools sign in through your browser, where you approve access in Studio. For a command-line tool, a remote machine, or an app without a browser, choose **Create key** and pick **Read only** or **Read and start chats**. Studio shows a personal key only once.

## Expected result

The task can use the approved connection for the requested workflow and reports when access is missing. A tool you connect to Studio appears in **Connect agents** and works with the access you approved.

## Recovery

Check the connection status and requested permission. Reconnect only from the app in **Explore** -&gt; **Apps**, then return to the original task. To stop a tool from using Studio, choose **Disconnect** or **Revoke key** next to it in **Connect agents**. A disconnected tool loses access right away, and chats it already started keep running. Anything using a revoked key stops working immediately. For a stale connection, disconnect it and connect again.

## Caveats

Do not paste credentials into a task or documentation. A connected app does not authorize unrelated data access or external actions. Approve only tools you recognise: a tool you connect to Studio can see your projects, files, and chats. Studio's MCP server accepts remote Streamable HTTP connections only, so a tool limited to local servers needs a bridge. The iOS app does not offer **Create key**.

## Last verified

2026-11-25

## Related capabilities

- related: /docs/capabilities/skills
