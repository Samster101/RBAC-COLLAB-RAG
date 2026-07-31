export interface IWorkspace {
  id: string;
  name: string;
  description: string;
  logo: string;
  hostname: string;
  defaultSpaceId: string;
  customDomain: string;
  enableInvite: boolean;
  settings: IWorkspaceSettings;
  status: string;
  createdAt: Date;
  updatedAt: Date;
  emailDomains: string[];
  trashRetentionDays?: number;
  memberCount?: number;
}

export interface IWorkspaceSettings {
  ai?: IWorkspaceAiSettings;
  api?: IWorkspaceApiSettings;
  templates?: IWorkspaceTemplateSettings;
}

export interface IWorkspaceApiSettings {
  restrictToAdmins?: boolean;
}

export interface IWorkspaceAiSettings {
  search?: boolean;
  generative?: boolean;
  mcp?: boolean;
  chat?: boolean;
}

export interface IWorkspaceTemplateSettings {
  allowMemberTemplates?: boolean;
}

export type WorkspaceConfigSource = "workspace" | "environment" | "none";

export interface IWorkspaceConfigItem {
  key: string;
  label: string;
  description: string;
  category: "AI and search" | "Email";
  secret: boolean;
  input: "text" | "password" | "number" | "boolean" | "select";
  options?: string[];
  configured: boolean;
  source: WorkspaceConfigSource;
  version: number;
  updatedAt: string | null;
}

export interface ICreateInvite {
  role: string;
  emails: string[];
  groupIds: string[];
}

export interface IInvitation {
  id: string;
  role: string;
  email: string;
  workspaceId: string;
  invitedById: string;
  createdAt: Date;
  enforceSso: boolean;
}

export interface IInvitationLink {
  inviteLink: string;
}

export interface IAcceptInvite {
  invitationId: string;
  name: string;
  password: string;
  token: string;
}

export interface IPublicWorkspace {
  id: string;
  name: string;
  logo: string;
  hostname: string;
  enforceSso: boolean;
  authProviders: { id: string; type: string; name: string }[];
}
