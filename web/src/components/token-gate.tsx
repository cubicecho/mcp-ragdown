import { useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useAppForm } from "@/components/app-form";
import { CenteredCardLayout } from "@/components/centered-card-layout";
import { PasswordField } from "@/components/password-field";
import { Code } from "@/components/ui/code";
import { KeyRound } from "@/components/ui/icons";
import { setToken, useNeedsAuth } from "@/lib/auth";

/**
 * The app, until any request is refused for want of the token, then a form for the server's token.
 * Submitting stores it and refetches everything, so the page that asked is the page that comes back.
 */
export function TokenGate({ children }: { children: ReactNode }) {
  const needsAuth = useNeedsAuth();
  const queryClient = useQueryClient();
  const form = useAppForm({
    defaultValues: { token: "" },
    onSubmit: ({ value }) => {
      setToken(value.token.trim());
      form.reset();
      void queryClient.invalidateQueries();
    },
  });

  if (!needsAuth) {
    return children;
  }

  return (
    <form
      className="h-full"
      onSubmit={(event) => {
        event.preventDefault();
        void form.handleSubmit();
      }}
    >
      <CenteredCardLayout
        className="min-h-full"
        iconSlot={<KeyRound aria-hidden />}
        title="Token required"
        description={
          <>
            This server was started with <Code>RAGDOWN_TOKEN</Code>. Enter it to read the index.
          </>
        }
        contentSlot={
          <PasswordField
            form={form}
            name="token"
            label="Token"
            placeholder="Bearer token"
            autoComplete="current-password"
            autoFocus
            showLabel="Show token"
            hideLabel="Hide token"
            validators={{
              onChange: ({ value }) => (value.trim() ? undefined : "Enter the token."),
            }}
          />
        }
        footerActionsSlot={
          <form.AppForm>
            <form.Subscribe selector={(state) => !state.values.token.trim()}>
              {(empty) => (
                <form.SubmitButton
                  loadingLabel="Unlocking…"
                  disabled={empty}
                  createLabel="Unlock"
                />
              )}
            </form.Subscribe>
          </form.AppForm>
        }
      />
    </form>
  );
}
