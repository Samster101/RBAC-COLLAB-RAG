import React from "react";
import { Group, Text } from "@mantine/core";
import classes from "./auth.module.css";

type AuthLayoutProps = {
  children: React.ReactNode;
};

export function AuthLayout({ children }: AuthLayoutProps) {
  return (
    <>
      <Group justify="center" gap={10} className={classes.logo}>
        <img
          src="/icons/favicon-32x32.png"
          alt="Docmost"
          width={24}
          height={24}
        />
        <Text size="28px" fw={600} style={{ userSelect: "none" }}>
          Docmost
        </Text>
      </Group>
      {children}
    </>
  );
}
