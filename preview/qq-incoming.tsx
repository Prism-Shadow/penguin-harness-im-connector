// Loaded by the bundled QQ preview only. It owns no API or IPC channel.
import "./qq-incoming.css";
import type { ReactNode } from "react";

interface Details {
  label: string;
  media: { label: string; text?: string }[];
}

export function QQHeader({ entry, pictures }: { entry: Details; pictures?: ReactNode }) {
  return (
    <>
      <div className="qq-from" dir="auto">{entry.label}</div>
      {pictures}
      {entry.media.map(({ label, text }, index) =>
        text ? (
          <details className="qq-file" key={index}>
            <summary>{label}</summary>
            <div dir="auto">{text}</div>
          </details>
        ) : label === "图片" && pictures ? null : (
          <span className="qq-info" key={index}>{label}</span>
        )
      )}
    </>
  );
}
