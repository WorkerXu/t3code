import type { SlackManifestResponse } from "./types.ts";

export const SLACK_CREATE_APP_URL = "https://api.slack.com/apps?new_app=1";

export const SLACK_USER_TOKEN_SCOPES = [
  "channels:read",
  "channels:history",
  "groups:read",
  "groups:history",
  "im:read",
  "im:history",
  "mpim:read",
  "mpim:history",
  "users:read",
  "chat:write",
  "files:read",
  "files:write",
] as const;

export function buildSlackAppManifest(): SlackManifestResponse {
  const scopes = [...SLACK_USER_TOKEN_SCOPES];
  const json = {
    display_information: {
      name: "T3 Workbench Companion",
      description:
        "Private companion chat (Muse / Dot) and read-only thread mentions for T3 Code Workbench.",
      background_color: "#1f2328",
    },
    oauth_config: {
      scopes: {
        user: scopes,
      },
    },
    settings: {
      org_deploy_enabled: false,
      socket_mode_enabled: false,
      token_rotation_enabled: false,
    },
  } as const;

  const yamlScopes = scopes.map((scope) => `      - ${scope}`).join("\n");
  const yaml = [
    "display_information:",
    "  name: T3 Workbench Companion",
    '  description: "Private companion chat (Muse / Dot) and read-only thread mentions for T3 Code Workbench."',
    '  background_color: "#1f2328"',
    "oauth_config:",
    "  scopes:",
    "    user:",
    yamlScopes,
    "settings:",
    "  org_deploy_enabled: false",
    "  socket_mode_enabled: false",
    "  token_rotation_enabled: false",
    "",
  ].join("\n");

  return {
    yaml,
    json,
    scopes,
    createUrl: SLACK_CREATE_APP_URL,
  };
}
