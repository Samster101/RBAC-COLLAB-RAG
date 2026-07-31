import { handleAttachmentUpload } from "@docmost/editor-ext";
import { uploadFile } from "@/features/page/services/page-service.ts";
import { notifications } from "@mantine/notifications";
import { getFileUploadSizeLimit } from "@/lib/config.ts";
import { formatBytes } from "@/lib";
import i18n from "@/i18n.ts";
import {
  currentUserCanUploadFiles,
  MEMBER_UPLOAD_PERMISSION_MESSAGE,
} from "@/lib/upload-permissions.ts";

export const uploadAttachmentAction = handleAttachmentUpload({
  onUpload: async (file: File, pageId: string): Promise<any> => {
    try {
      return await uploadFile(file, pageId);
    } catch (err) {
      notifications.show({
        color: "red",
        message: err?.response.data.message,
      });
      throw err;
    }
  },
  validateFn: (file, allowMedia: boolean) => {
    if (!currentUserCanUploadFiles()) {
      notifications.show({
        color: "red",
        message: i18n.t(MEMBER_UPLOAD_PERMISSION_MESSAGE),
      });
      return false;
    }

    if (
      (file.type.includes("image/") ||
        file.type.includes("video/") ||
        file.type === "application/pdf") &&
      !allowMedia
    ) {
      return false;
    }
    if (file.size > getFileUploadSizeLimit()) {
      notifications.show({
        color: "red",
        message: i18n.t("File exceeds the {{limit}} attachment limit", {
          limit: formatBytes(getFileUploadSizeLimit()),
        }),
      });
      return false;
    }

    return true;
  },
});
