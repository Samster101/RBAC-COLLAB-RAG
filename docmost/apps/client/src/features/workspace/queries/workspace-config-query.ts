import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  deleteWorkspaceConfig,
  getWorkspaceConfig,
  updateWorkspaceConfig,
} from "../services/workspace-service";

export const workspaceConfigQueryKey = ["workspace-config"] as const;

export function useWorkspaceConfigQuery() {
  return useQuery({
    queryKey: workspaceConfigQueryKey,
    queryFn: getWorkspaceConfig,
  });
}

export function useUpdateWorkspaceConfigMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: updateWorkspaceConfig,
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: workspaceConfigQueryKey }),
  });
}

export function useDeleteWorkspaceConfigMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: deleteWorkspaceConfig,
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: workspaceConfigQueryKey }),
  });
}
