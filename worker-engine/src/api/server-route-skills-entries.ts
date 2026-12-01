import type { AuthContext } from "./middleware/auth.ts";
import type { RouteEntry } from "./route-registry.ts";
import type { ServerRouteEntriesScope } from "./server-route-entries.ts";

export function buildSkillsRouteEntries(
  scope: ServerRouteEntriesScope,
): Array<RouteEntry<AuthContext> | false | null | undefined> {
  const {
    wrappedBindSkillToTask,
    wrappedCreateSkill,
    wrappedDeleteSkillCover,
    wrappedGetSkill,
    wrappedGetSkillCoverAsset,
    wrappedGetSkillFiles,
    wrappedLikeSkill,
    wrappedListSkillBindings,
    wrappedListSkills,
    wrappedPutSkillCover,
    wrappedUnbindSkillFromTask,
    wrappedUnlikeSkill,
    wrappedUpdateSkill,
  } = scope;

  return [
    { id: "skills.list", method: "GET", path: "/skills", access: "optional-auth", handler: wrappedListSkills },
    { id: "skills.create", method: "POST", path: "/skills", access: "auth", handler: wrappedCreateSkill },
    {
      id: "skills.update",
      method: "PATCH",
      path: "/skills/:skillId(segment)",
      access: "auth",
      handler: wrappedUpdateSkill,
    },
    {
      id: "skills.files",
      method: "GET",
      path: "/skills/:skillId(segment)/files",
      access: "optional-auth",
      handler: wrappedGetSkillFiles,
    },
    {
      id: "skills.like",
      method: "POST",
      path: "/skills/:skillId(segment)/like",
      access: "auth",
      handler: wrappedLikeSkill,
    },
    {
      id: "skills.unlike",
      method: "DELETE",
      path: "/skills/:skillId(segment)/like",
      access: "auth",
      handler: wrappedUnlikeSkill,
    },
    {
      id: "skills.bindings",
      method: "POST",
      path: "/skills/:skillId(segment)/bindings",
      access: "auth",
      handler: wrappedBindSkillToTask,
    },
    {
      id: "skills.bindings.list",
      method: "GET",
      path: "/skills/:skillId(segment)/bindings",
      access: "auth",
      handler: wrappedListSkillBindings,
    },
    {
      id: "skills.bindings.unbind",
      method: "DELETE",
      path: "/skills/:skillId(segment)/bindings",
      access: "auth",
      handler: wrappedUnbindSkillFromTask,
    },
    {
      id: "skills.cover.put",
      method: "PUT",
      path: "/skills/:skillId(segment)/cover",
      access: "auth",
      handler: wrappedPutSkillCover,
    },
    {
      id: "skills.cover.delete",
      method: "DELETE",
      path: "/skills/:skillId(segment)/cover",
      access: "auth",
      handler: wrappedDeleteSkillCover,
    },
    {
      id: "skills.cover.asset",
      method: ["GET", "HEAD"],
      path: "/skills/:skillId(segment)/cover/:asset(segment)",
      access: "optional-auth",
      handler: wrappedGetSkillCoverAsset,
    },
    {
      id: "skills.get",
      method: "GET",
      path: "/skills/:skillId(segment)",
      access: "optional-auth",
      handler: wrappedGetSkill,
    },
  ];
}
