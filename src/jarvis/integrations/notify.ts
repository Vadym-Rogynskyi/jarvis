import { spawn } from "node:child_process";

/**
 * Notifications that reach you when the Jarvis window is closed:
 *  - Windows toast notifications (built into Windows 10/11, no install)
 *  - Email to your own address through Gmail with an app password (Settings → Morning email)
 * Emails only ever go to the address you saved in Settings; Jarvis never emails anyone else on its own.
 */
export interface Notifier {
  toast(title: string, body: string): Promise<void>;
  email(to: string, subject: string, text: string, html: string): Promise<void>;
  canEmail(): boolean;
}

const xml = (s: string) => s.replace(/[<>&'"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" })[c]!);

/** PowerShell script that shows a toast using the Windows notification API (attributed to PowerShell). */
export function toastScript(title: string, body: string): string {
  const content = `<toast><visual><binding template="ToastGeneric"><text>${xml(title)}</text><text>${xml(body)}</text></binding></visual></toast>`;
  return [
    "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
    "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null",
    "$x = New-Object Windows.Data.Xml.Dom.XmlDocument",
    `$x.LoadXml('${content.replace(/'/g, "''")}')`,
    "$t = New-Object Windows.UI.Notifications.ToastNotification $x",
    "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show($t)",
  ].join("; ");
}

export function systemNotifier(env: NodeJS.ProcessEnv): Notifier {
  return {
    async toast(title, body) {
      if (process.platform !== "win32") return;
      await new Promise<void>((resolve) => {
        const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", toastScript(title, body)], { windowsHide: true, stdio: "ignore" });
        child.on("error", () => resolve());
        child.on("close", () => resolve());
      });
    },
    canEmail() {
      return Boolean(env.JARVIS_EMAIL?.trim() && env.JARVIS_EMAIL_APP_PASSWORD?.trim());
    },
    async email(to, subject, text, html) {
      const user = env.JARVIS_EMAIL?.trim();
      const pass = env.JARVIS_EMAIL_APP_PASSWORD?.replace(/\s+/g, "");
      if (!user || !pass) throw new Error("Email isn't set up (Settings → Morning email).");
      const { default: nodemailer } = await import("nodemailer");
      const t = nodemailer.createTransport({ host: "smtp.gmail.com", port: 465, secure: true, auth: { user, pass } });
      await t.sendMail({ from: `Jarvis <${user}>`, to, subject, text, html });
    },
  };
}
