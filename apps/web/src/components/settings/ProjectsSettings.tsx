import { T, useGT } from "gt-react";
import { FolderOpenIcon, FolderPlusIcon } from "lucide-react";

import { openCommandPalette } from "../../commandPaletteBus";
import { PageEmptyState } from "../PageEmptyState";
import { Button } from "../ui/button";
import { ProjectSettingsPanel } from "./ProjectSettingsPanel";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsScopeNotice } from "./SettingsScopeNotice";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";

export function ProjectsSettings() {
  const gt = useGT();
  const { scope, groups } = useSettingsScope();
  if (scope.kind === "project") {
    return <ProjectSettingsPanel key={scope.group.projectKey} group={scope.group} />;
  }
  if (scope.kind === "unavailable") {
    return (
      <SettingsPageContainer>
        <p className="text-sm text-muted-foreground">{scope.message}</p>
      </SettingsPageContainer>
    );
  }
  return (
    <SettingsPageContainer className="min-h-full">
      <div className="flex flex-1 flex-col justify-center gap-4">
        <PageEmptyState
          icon={<FolderOpenIcon />}
          title={gt`Choose a project`}
          description={gt`Choose a project to manage its name and icon.`}
        >
          <Button
            size="sm"
            variant="outline"
            onClick={() => openCommandPalette({ open: "add-project" })}
          >
            <FolderPlusIcon />
            <T>Add project</T>
          </Button>
        </PageEmptyState>
        {groups.length > 0 ? (
          <SettingsSection title={gt`Your projects`} variant="plain">
            <SettingsScopeNotice inline target="project" />
          </SettingsSection>
        ) : null}
      </div>
    </SettingsPageContainer>
  );
}
