import { expect, test } from "bun:test";
import {
  PROVIDER_AUTH_LIFECYCLE_EVENT_VALUES,
  PROVIDER_AUTH_LIFECYCLE_EVENTS,
  PROVIDER_AUTH_SOURCE_VALUES,
  PROVIDER_AUTH_SOURCES,
} from "../provider-auth-contract";

test("pins the shared provider-auth wire literals", () => {
  expect(PROVIDER_AUTH_SOURCES).toEqual({
    userSubscription: "user_subscription",
    customProxy: "custom_proxy",
    studio: "studio",
  });
  expect(PROVIDER_AUTH_SOURCE_VALUES).toEqual(["user_subscription", "custom_proxy", "studio"]);
  expect(PROVIDER_AUTH_LIFECYCLE_EVENTS).toEqual({
    threadRecovered: "session.thread_recovered",
  });
  expect(PROVIDER_AUTH_LIFECYCLE_EVENT_VALUES).toEqual(["session.thread_recovered"]);
});
