import { Alert, Divider, Loader, Paper, Stack, Text } from "@mantine/core";
import { Helmet } from "react-helmet-async";
import { Navigate } from "react-router-dom";
import SettingsTitle from "@/components/settings/settings-title";
import WorkspaceConfigRow from "@/features/workspace/components/settings/components/workspace-config-row";
import { useWorkspaceConfigQuery } from "@/features/workspace/queries/workspace-config-query";
import useUserRole from "@/hooks/use-user-role";
import { getAppName } from "@/lib/config";

export default function WorkspaceConfig() {
  const { isOwner } = useUserRole();
  const { data, isLoading, isError } = useWorkspaceConfigQuery();

  if (!isOwner) return <Navigate to="/settings/workspace" replace />;

  const categories = ["AI and search", "Email"] as const;

  return (
    <>
      <Helmet>
        <title>Integration Settings - {getAppName()}</title>
      </Helmet>
      <SettingsTitle title="Integrations" />
      <Alert color="blue" mb="md">
        Workspace overrides are encrypted. Existing values are never displayed;
        enter a new value to replace one. Deployment defaults remain active when
        no override exists.
      </Alert>
      {isLoading && <Loader />}
      {isError && (
        <Alert color="red">Unable to load integration settings.</Alert>
      )}
      <Stack gap="lg">
        {categories.map((category) => {
          const items =
            data?.items.filter((item) => item.category === category) ?? [];
          if (!items.length) return null;
          return (
            <Paper withBorder p="lg" key={category}>
              <Text fw={600} size="lg">
                {category}
              </Text>
              {items.map((item, index) => (
                <div key={item.key}>
                  {index > 0 && <Divider />}
                  <WorkspaceConfigRow item={item} />
                </div>
              ))}
            </Paper>
          );
        })}
      </Stack>
    </>
  );
}
