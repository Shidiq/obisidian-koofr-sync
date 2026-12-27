// Just enough of the Obsidian API to run a whole sync under Node.
export class TFile {
  constructor(public path: string, public stat: { size: number; mtime: number }) {}
}
export class Notice {
  static log: Notice[] = [];
  messages: string[];
  hidden = false;
  constructor(message: string, public duration?: number) {
    this.messages = [message];
    Notice.log.push(this);
  }
  setMessage(m: string) {
    this.messages.push(m);
    return this;
  }
  hide() {
    this.hidden = true;
  }
}
export const Platform = { isMobile: false };
export const normalizePath = (p: string) => p.replace(/[\u00A0\u202F]/g, " ").normalize("NFC");
export const http = { handler: async (_req: any): Promise<any> => ({ status: 500 }) };
export const requestUrl = (req: any) => http.handler(req);
export class Plugin {
  data: any = null;
  manifest = { id: "koofr-webdav-sync", dir: ".obsidian/plugins/koofr-webdav-sync" };
  constructor(public app: any) {}
  async loadData() {
    return this.data;
  }
  async saveData(d: any) {
    this.data = JSON.parse(JSON.stringify(d));
  }
}
export class PluginSettingTab {}
export class Setting {}
