// The notice to a driver when the office makes a staff card or a start code
// for them (server#391): who made it, and to call the office if they did not
// expect it. Japanese first, then English: accounts have no language setting.
// Never the start code or anything else that opens the account.
import type { Action, NoticeData } from "./handler.ts";

export interface Notice {
  subject: string;
  text: string;
}

/** Names come from staff: one line, at most 60 characters. */
function short(v?: string | null): string | undefined {
  if (!v) return undefined;
  // deno-lint-ignore no-control-regex
  return [...v.replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, " ").trim()].slice(0, 60).join("") || undefined;
}

export function cardNotice(action: Action, email: string, data: NoticeData): Notice {
  const name = data.operator_name ?? {};
  const ja = short(name.ja) ?? short(name.en);
  const en = short(name.en) ?? short(name.ja);
  const by = short(data.by_name);
  const card = action === "make_card";
  const text = [
    `${ja ? `「${ja}」で` : ""}${
      card ? "あなたのスタッフカードが作られました。" : "あなたのスタッフカードの新しい開始コードが作られました。"
    }`,
    `作った人：${by ?? "営業所の担当者（名前は登録されていません）"}`,
    "",
    card
      ? "カードと開始コードは、営業所で受け取ってください。前のカードがある場合は、もう使えません。"
      : "開始コードは、営業所で受け取ってください。前の暗証番号は、もう使えません。",
    "",
    "心当たりがない場合は、営業所にお電話ください。",
    "",
    "----",
    "",
    card
      ? `A staff card was made for you${en ? ` at ${en}` : ""}.`
      : `A new start code was made for your staff card${en ? ` at ${en}` : ""}.`,
    `Made by: ${by ?? "someone at your office (no name set)"}`,
    "",
    card
      ? "Your office will give you the card and its start code. If you had a card before, it no longer works."
      : "Your office will give you the start code. Your old PIN no longer works.",
    "",
    "If you did not expect this, please call your office.",
    "",
    "--",
    `このメールは、Buspilotのスタッフ（${email}）に自動送信しています。このメールは送信専用です。`,
    `Buspilot sent this email automatically to its staff member ${email}. This address does not receive replies.`,
    "バスパイロット · Buspilot · https://buspilot.org",
  ].join("\n");
  return {
    subject: card
      ? "スタッフカードが作られました / A staff card was made for you"
      : "スタッフカードの開始コードが作られました / New start code for your staff card",
    text,
  };
}
