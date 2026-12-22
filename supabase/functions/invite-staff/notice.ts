// The notice to a person who already has an account when an owner adds them
// as staff (office#156). New addresses get Supabase's invite email instead
// (supabase/templates/invite.html); this says the same in plain text, for the
// one role they were given. Japanese first, then English: accounts have no
// language setting. No link to sign in and no code: they open the app as
// usual and get the code email there.

import type { Role } from "./handler.ts";

export interface Notice {
  subject: string;
  text: string;
}

/**
 * The notice for `email`, added to the operator `name` with `role`.
 * `officeUrl` is Buspilot Office's address, shown to office staff if set.
 */
export function addedNotice(
  email: string,
  role: Role,
  name: { ja?: string; en?: string },
  officeUrl: string | null,
): Notice {
  const office = officeUrl ? officeUrl.replace(/\/+$/, "") : null;
  const ja = name.ja ?? name.en;
  const en = name.en ?? name.ja;
  const what = role === "driver"
    ? {
      ja: "Buspilot Crewのアプリを開いて、このメールアドレスでログインしてください。",
      en: "Open the Buspilot Crew app and sign in with this email address.",
    }
    : {
      ja: `${office ? `${office} で` : ""}Buspilot Officeを開いて、このメールアドレスでログインしてください。`,
      en: `Open Buspilot Office${office ? ` at ${office}` : ""} and sign in with this email address.`,
    };
  // Office reads the person's operators again when it opens; Crew only when
  // it is set up, so drivers already using it set it up again.
  const already = role === "driver"
    ? {
      ja: "すでにBuspilot Crewを使っている場合は、メニューの「設定をやり直す」から選んでください。",
      en: 'If you already use Crew, choose it with "Set up again" in the menu.',
    }
    : {
      ja: "すでにログインしている場合は、Buspilot Officeを開き直すと表示されます。",
      en: "If you are already signed in, open Office again to see it.",
    };
  const roleName = {
    owner: { ja: "オーナー", en: "an owner" },
    editor: { ja: "編集者", en: "an editor" },
    driver: { ja: "運転手", en: "a driver" },
  }[role];
  const text = [
    `${ja ? `「${ja}」の` : ""}${roleName.ja}として、Buspilotに追加されました。`,
    "",
    what.ja,
    "いつものとおり、ログインコードをメールでお送りします。パスワードはいりません。",
    already.ja,
    "",
    "心当たりがない場合は、追加した事業者にお問い合わせください。",
    "",
    "----",
    "",
    `You have been added to Buspilot as ${roleName.en}${en ? ` of ${en}` : ""}.`,
    "",
    what.en,
    "As usual, we will send you a sign-in code by email. You do not need a password.",
    already.en,
    "",
    "If you did not expect this, please contact the organisation that added you.",
    "",
    "--",
    `このメールは、Buspilot Officeの管理者がこのメールアドレス（${email}）をスタッフとして追加したため、自動送信しています。このメールは送信専用です。`,
    `Buspilot sent this email automatically because an administrator in Buspilot Office added this address (${email}) as staff. This address does not receive replies.`,
    "バスパイロット · Buspilot · https://buspilot.org",
  ].join("\n");
  return {
    subject: `Buspilotに追加されました / You have been added to Buspilot${en ? `: ${en}` : ""}`,
    text,
  };
}
