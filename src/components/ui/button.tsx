import type { ButtonHTMLAttributes } from "react";

// Card #719: every action looks like a button, in one of three looks: the main action (blue),
// any other action and Cancel (gray, bordered), and removing or deleting (red border; the final
// "yes" of a confirmation is filled red). Links that only go to another page stay links.

export type ButtonVariant = "primary" | "secondary" | "danger" | "danger-solid";

const LOOK: Record<ButtonVariant, string> = {
  primary: "bg-blue-600 border-blue-600 text-white hover:bg-blue-500",
  secondary: "bg-slate-800 border-slate-500 text-slate-100 hover:bg-slate-700",
  danger: "bg-transparent border-red-700 text-red-300 hover:bg-red-950",
  "danger-solid": "bg-red-600 border-red-600 text-white hover:bg-red-500",
};

export type ButtonSize = "normal" | "small" | "icon";

/** The classes of a button (also for a link or a file chooser that should look like one). "icon" is a small
 *  square for a button that shows only a symbol (×, ↑): give it an aria-label and a title saying what it does. */
export function buttonClass(variant: ButtonVariant = "secondary", size: ButtonSize = "normal"): string {
  const pad = size === "icon" ? "h-7 w-7 p-0 text-sm leading-none" : size === "small" ? "px-3 py-1 text-xs" : "px-4 py-2 text-sm";
  return `inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-md border font-semibold ${pad} ${LOOK[variant]} disabled:opacity-50 disabled:cursor-not-allowed focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-400`;
}

export function Button({ variant = "secondary", size = "normal", className = "", type = "button", ...rest }:
  ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant; size?: ButtonSize }) {
  return <button type={type} className={`${buttonClass(variant, size)} ${className}`.trim()} {...rest} />;
}
