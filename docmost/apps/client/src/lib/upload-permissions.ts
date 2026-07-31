import { UserRole } from "@/lib/types.ts";

export const MEMBER_UPLOAD_PERMISSION_MESSAGE =
  "Members do not have permission to upload files";

export function currentUserCanUploadFiles(): boolean {
  if (typeof localStorage === "undefined") {
    return false;
  }

  try {
    const currentUser = JSON.parse(
      localStorage.getItem("currentUser") ?? "null",
    );
    const role = currentUser?.user?.role;
    return role === UserRole.OWNER || role === UserRole.ADMIN;
  } catch {
    return false;
  }
}

export function createUploadPermissionError() {
  const error = new Error(MEMBER_UPLOAD_PERMISSION_MESSAGE) as Error & {
    response: { data: { message: string } };
  };
  error.response = {
    data: {
      message: MEMBER_UPLOAD_PERMISSION_MESSAGE,
    },
  };
  return error;
}
