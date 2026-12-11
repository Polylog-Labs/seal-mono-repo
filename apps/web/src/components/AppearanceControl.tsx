import { Moon, Sun } from "lucide-react";
import type { Appearance } from "../use-theme";
import { en, say, t } from "../../../shared/i18n/core";
const choices = [
  { value: "system", label: en("System"), name: en("System appearance") },
  { value: "light", label: en("Light"), name: en("Light mode") },
  { value: "blue", label: en("Dark"), name: en("Dark mode") },
] as const;
export function AppearanceControl({
  value,
  onChange,
}: {
  value: Appearance;
  onChange: (value: Appearance) => void;
}) {
  return (
    <div
      className="appearance-control"
      role="group"
      aria-label={t("Appearance")}
    >
      {choices.map((choice) => (
        <button
          key={choice.value}
          aria-label={say(choice.name)}
          aria-pressed={choice.value === value}
          onClick={() => onChange(choice.value)}
        >
          {choice.value === "light" ? (
            <Sun size={15} />
          ) : choice.value === "blue" ? (
            <Moon size={15} />
          ) : null}
          {say(choice.label)}
        </button>
      ))}
    </div>
  );
}
