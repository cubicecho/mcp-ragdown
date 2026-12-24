import {
  InputField,
  NumberField,
  SelectField,
  SwitchField,
  useAppForm,
} from "@/components/app-form";
import { DialogLayout } from "@/components/dialog-layout";
import { Section } from "@/components/section";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Code } from "@/components/ui/code";
import { useToast } from "@/components/ui/toast";
import { hookValueError } from "@/lib/folders";
import { errorMessage } from "@/lib/form-errors";
import { useSaveSettings } from "@/lib/queries";
import type { Settings } from "@/lib/server-api";
import { defaultMinScore, embedderOption, settingsChanges, settingsForm } from "@/lib/settings";

const countError = (value: number | null) =>
  value === null || (Number.isInteger(value) && value >= 0)
    ? undefined
    : "A whole number, 0 or more.";

/** The server takes an http or https address with no query or fragment; the form says so first. */
const publicUrlError = (value: string) => {
  if (!value.trim()) {
    return undefined;
  }
  try {
    const url = new URL(value.trim());
    if ((url.protocol === "http:" || url.protocol === "https:") && !url.search && !url.hash) {
      return undefined;
    }
  } catch {
    // Not a URL at all: the same answer.
  }
  return "An http:// or https:// address, such as http://ragdown.lan:8080.";
};

/**
 * The server-wide settings as one form. What is saved wins over the environment variable of the
 * same setting and applies at once; a number left empty goes back to the variable.
 */
export function EditServerSettings({
  settings,
  onClose,
}: {
  settings: Settings;
  onClose: () => void;
}) {
  const save = useSaveSettings();
  const toast = useToast();
  const form = useAppForm({
    defaultValues: settingsForm(settings),
    onSubmit: async ({ value }) => {
      try {
        await save.mutateAsync(settingsChanges(settings, value));
        toast(
          value.embedder === settings.embedder
            ? "Saved the server settings"
            : `Saved. Rebuilding the index with ${value.embedder}`,
          "positive",
        );
        onClose();
      } catch (error) {
        toast(`Could not save the server settings: ${errorMessage(error)}`);
      }
    },
  });
  const changed = () => Object.keys(settingsChanges(settings, form.state.values)).length > 0;
  const env = settings.env;

  return (
    <DialogLayout
      open
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
      title="Edit server settings"
      description="Kept in the server's database. A value saved here wins over its environment variable."
      hasUnsavedChanges={changed}
      contentSlot={
        <form
          id="edit-server-settings"
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void form.handleSubmit();
          }}
        >
          <SelectField
            form={form}
            name="embedder"
            label="Embedder"
            description={`The environment says ${env.embedder}.`}
            options={settings.embedders.map(({ name }) => ({ label: name, value: name }))}
          />
          <form.Subscribe selector={(state) => state.values.embedder}>
            {(embedder) =>
              embedder === settings.embedder ? null : (
                <Alert
                  variant="warning"
                  title="Saving rebuilds the whole index"
                  description="Every document is embedded again with the new model, which is downloaded first if it is not on the server. Search answers from what is indexed so far until it is done."
                />
              )
            }
          </form.Subscribe>
          <SwitchField
            form={form}
            name="watch"
            label="Watch for changes"
            description="Off, the index syncs at start and on ragdown_reindex only."
          />
          <SwitchField
            form={form}
            name="rootMcp"
            label="Serve every folder at /mcp"
            description="One MCP server over every folder with MCP on, where an agent names the folder in each call and can make new folders. Off, each folder has only its own address."
          />
          <SwitchField
            form={form}
            name="queryLog"
            label="Log searches"
            description="Each search, hook call and document read is saved in the server's database, for the Usage tab. Nothing is sent anywhere."
          />
          <SwitchField
            form={form}
            name="lanAdvertise"
            label="Advertise on the local network"
            description="Announces each MCP endpoint over mDNS, so tools on the same network, such as mcp-router, can find them without being given each address."
          />
          <InputField
            form={form}
            name="publicUrl"
            label="Public address"
            description="Where a browser reaches this page. A document an agent writes over MCP is linked to it here, for a host to open; empty, the link has no web address."
            placeholder={env.publicUrl ?? "http://ragdown.lan:8080"}
            validators={{ onChange: ({ value }) => publicUrlError(value) }}
          />
          <Section
            title="Search defaults"
            level={3}
            description={
              <>
                What <Code>ragdown_context</Code> injects before each prompt. Left empty, a value is
                the environment's, shown in the field.
              </>
            }
            contentSlot={
              <div className="grid gap-4 sm:grid-cols-2">
                <NumberField
                  form={form}
                  name="topK"
                  label="Sections per prompt"
                  min={0}
                  step={1}
                  placeholder={String(env.hook.topK)}
                  validators={{ onChange: ({ value }) => hookValueError("top_k", value) }}
                />
                <NumberField
                  form={form}
                  name="maxChars"
                  label="Characters per prompt"
                  min={0}
                  step={500}
                  placeholder={String(env.hook.maxChars)}
                  validators={{ onChange: ({ value }) => hookValueError("max_chars", value) }}
                />
                <form.Subscribe selector={(state) => state.values.embedder}>
                  {(embedder) => {
                    const unrelated = embedderOption(settings, embedder)?.unrelatedScore;
                    return (
                      <NumberField
                        form={form}
                        name="minScore"
                        label="Minimum score"
                        description={
                          typeof unrelated === "number"
                            ? `Cosine similarity, on the embedder's own scale. Keep it above ${unrelated}, which an unrelated prompt can score with ${embedder}.`
                            : "Cosine similarity, on the embedder's own scale."
                        }
                        step={0.05}
                        placeholder={String(defaultMinScore(settings, embedder))}
                      />
                    );
                  }}
                </form.Subscribe>
                <NumberField
                  form={form}
                  name="minRatio"
                  label="Share of the best hit"
                  description="The least a hit may score against the best one; 0 turns it off."
                  min={0}
                  max={1}
                  step={0.05}
                  placeholder={String(env.hook.minRatio)}
                  validators={{ onChange: ({ value }) => hookValueError("min_ratio", value) }}
                />
                <NumberField
                  form={form}
                  name="textLimit"
                  label="Characters per hit"
                  description="Longer sections are clipped in search results."
                  min={0}
                  step={500}
                  placeholder={String(env.textLimit)}
                  validators={{ onChange: ({ value }) => countError(value) }}
                />
                <NumberField
                  form={form}
                  name="maxPerDocument"
                  label="Sections per document"
                  description="The most sections of one document a search or a prompt gets; 0 is no cap."
                  min={0}
                  step={1}
                  placeholder={String(env.maxPerDocument)}
                  validators={{ onChange: ({ value }) => countError(value) }}
                />
                <NumberField
                  form={form}
                  name="followLinks"
                  label="Hits that follow links"
                  description="How many of a search's best hits bring in the documents their section links; 0 is none."
                  min={0}
                  step={1}
                  placeholder={String(env.followLinks)}
                  validators={{ onChange: ({ value }) => countError(value) }}
                />
              </div>
            }
          />
        </form>
      }
      footerActionsSlot={(close) => (
        <>
          <Button variant="outline" onClick={close} content="Cancel" />
          <form.AppForm>
            <form.Subscribe
              selector={(state) =>
                Object.keys(settingsChanges(settings, state.values)).length === 0
              }
            >
              {(unchanged) => (
                <form.SubmitButton
                  form="edit-server-settings"
                  loadingLabel="Saving…"
                  disabled={unchanged}
                  createLabel="Save"
                />
              )}
            </form.Subscribe>
          </form.AppForm>
        </>
      )}
    />
  );
}
