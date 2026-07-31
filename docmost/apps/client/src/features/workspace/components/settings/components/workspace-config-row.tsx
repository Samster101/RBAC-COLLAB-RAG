import { useEffect, useState } from "react";
import {
  Badge,
  Button,
  Group,
  PasswordInput,
  Select,
  Stack,
  Switch,
  Text,
  TextInput,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IWorkspaceConfigItem } from "../../../types/workspace.types";
import {
  useDeleteWorkspaceConfigMutation,
  useUpdateWorkspaceConfigMutation,
} from "../../../queries/workspace-config-query";

type Props = { item: IWorkspaceConfigItem };

export default function WorkspaceConfigRow({ item }: Props) {
  const [value, setValue] = useState("");
  const updateMutation = useUpdateWorkspaceConfigMutation();
  const deleteMutation = useDeleteWorkspaceConfigMutation();

  useEffect(() => setValue(""), [item.key, item.version]);

  const errorMessage = (error: unknown) => {
    const responseMessage = (
      error as { response?: { data?: { message?: string } } }
    )?.response?.data?.message;
    return responseMessage ?? "Failed to update setting";
  };

  const save = async () => {
    try {
      await updateMutation.mutateAsync({
        key: item.key,
        value,
        expectedVersion: item.version,
      });
      setValue("");
      notifications.show({ message: `${item.label} updated` });
    } catch (error) {
      notifications.show({ message: errorMessage(error), color: "red" });
    }
  };

  const remove = async () => {
    try {
      await deleteMutation.mutateAsync({
        key: item.key,
        expectedVersion: item.version,
      });
      notifications.show({
        message: `${item.label} now uses the deployment default`,
      });
    } catch (error) {
      notifications.show({ message: errorMessage(error), color: "red" });
    }
  };

  const commonProps = {
    label: item.label,
    description: item.description,
  };

  let input;
  if (item.input === "password") {
    input = (
      <PasswordInput
        {...commonProps}
        value={value}
        onChange={(event) => setValue(event.currentTarget.value)}
        placeholder={
          item.configured ? "Enter a replacement value" : "Enter value"
        }
        autoComplete="new-password"
      />
    );
  } else if (item.input === "select") {
    input = (
      <Select
        {...commonProps}
        data={item.options ?? []}
        value={value || null}
        onChange={(next) => setValue(next ?? "")}
        placeholder={
          item.configured ? "Select to override current value" : "Select value"
        }
      />
    );
  } else if (item.input === "boolean") {
    input = (
      <Stack gap={4}>
        <Text fw={500} size="sm">
          {item.label}
        </Text>
        <Text c="dimmed" size="xs">
          {item.description}
        </Text>
        <Switch
          checked={value === "true"}
          onChange={(event) => setValue(String(event.currentTarget.checked))}
          label={
            value
              ? value === "true"
                ? "Enabled"
                : "Disabled"
              : "Choose a value to override"
          }
        />
      </Stack>
    );
  } else {
    input = (
      <TextInput
        {...commonProps}
        type={item.input === "number" ? "number" : "text"}
        min={item.input === "number" ? 1 : undefined}
        value={value}
        onChange={(event) => setValue(event.currentTarget.value)}
        placeholder={
          item.configured ? "Enter a replacement value" : "Enter value"
        }
      />
    );
  }

  return (
    <Stack gap="xs" py="md">
      <Group justify="space-between" align="flex-start" wrap="nowrap">
        <div style={{ flex: 1 }}>{input}</div>
        <Badge
          mt={26}
          variant="light"
          color={
            item.source === "workspace"
              ? "blue"
              : item.source === "environment"
                ? "gray"
                : "orange"
          }
        >
          {item.source === "workspace"
            ? "Workspace override"
            : item.source === "environment"
              ? "Deployment default"
              : "Not configured"}
        </Badge>
      </Group>
      <Group justify="flex-end">
        {item.source === "workspace" && (
          <Button
            variant="subtle"
            color="red"
            onClick={remove}
            loading={deleteMutation.isPending}
          >
            Remove override
          </Button>
        )}
        <Button
          onClick={save}
          disabled={!value}
          loading={updateMutation.isPending}
        >
          Save
        </Button>
      </Group>
    </Stack>
  );
}
