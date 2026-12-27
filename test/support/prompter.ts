/*
 * Copyright 2026 the Sunbeam contributors
 * SPDX-License-Identifier: MIT
 */

import { type Prompter } from '../../src/views/Prompter';
import { type PickItem } from '../../src/views/sessionPresentation';

/** Answers prompts from a script and records what it was shown. */
export class ScriptedPrompter implements Prompter {
  readonly picks: PickItem[][] = [];
  readonly choices: { message: string; detail: string; actions: string[] }[] = [];
  readonly confirms: { message: string; detail: string }[] = [];
  /** May answer later (a promise), to look at the UI while the QuickPick is open. */
  pickWith: (items: PickItem[]) => PickItem | undefined | Promise<PickItem | undefined> = () =>
    undefined;
  inputValue: string | undefined;
  confirmAnswer = true;
  /** May answer later (a promise), to act while the confirmation is open (#133 review). */
  confirmWith: ((message: string) => boolean | Promise<boolean>) | undefined;
  chooseWith: (message: string, actions: string[]) => string | undefined = (_m, actions) =>
    actions[0];
  pickManyWith: (items: PickItem[]) => PickItem[] | undefined = (items) =>
    items.filter((i) => i.picked && !i.separator);
  browseValue: string | undefined;
  /** File dialogs (#131): the path to answer. */
  browseFileValue: string | undefined;
  readonly fileDialogs: { title: string; defaultDir: string }[] = [];
  /** Save dialogs (#187): the path to answer, and what was asked. */
  saveFileValue: string | undefined;
  readonly saveDialogs: { title: string; defaultPath: string }[] = [];
  /** Files handed to the system's default app (#189); never actually opened. */
  readonly defaultAppFiles: string[] = [];
  /** Search QuickPicks (#77): the query to type, and which result to pick. */
  searchQuery = '';
  searchWith: (items: PickItem[]) => PickItem | undefined = () => undefined;

  reset(): void {
    this.picks.length = 0;
    this.choices.length = 0;
    this.confirms.length = 0;
    this.pickWith = () => undefined;
    this.chooseWith = (_m, actions) => actions[0];
    this.pickManyWith = (items) => items.filter((i) => i.picked && !i.separator);
    this.confirmAnswer = true;
    this.confirmWith = undefined;
    this.inputValue = undefined;
    this.browseValue = undefined;
    this.browseFileValue = undefined;
    this.fileDialogs.length = 0;
    this.saveFileValue = undefined;
    this.saveDialogs.length = 0;
    this.defaultAppFiles.length = 0;
    this.searchQuery = '';
    this.searchWith = () => undefined;
  }

  pick(items: PickItem[]): Promise<PickItem | undefined> {
    this.picks.push(items);
    return Promise.resolve(this.pickWith(items));
  }
  input(): Promise<string | undefined> {
    return Promise.resolve(this.inputValue);
  }
  confirm(message: string, detail: string): Promise<boolean> {
    this.confirms.push({ message, detail });
    return Promise.resolve(this.confirmWith ? this.confirmWith(message) : this.confirmAnswer);
  }
  choose(message: string, detail: string, actions: string[]): Promise<string | undefined> {
    this.choices.push({ message, detail, actions });
    return Promise.resolve(this.chooseWith(message, actions));
  }
  pickMany(items: PickItem[]): Promise<PickItem[] | undefined> {
    this.picks.push(items);
    return Promise.resolve(this.pickManyWith(items));
  }
  browseFolder(): Promise<string | undefined> {
    return Promise.resolve(this.browseValue);
  }
  browseFile(title: string, defaultDir: string): Promise<string | undefined> {
    this.fileDialogs.push({ title, defaultDir });
    return Promise.resolve(this.browseFileValue);
  }
  saveFile(title: string, defaultPath: string): Promise<string | undefined> {
    this.saveDialogs.push({ title, defaultPath });
    return Promise.resolve(this.saveFileValue);
  }
  openInDefaultApp(file: string): Promise<void> {
    this.defaultAppFiles.push(file);
    return Promise.resolve();
  }
  search(options: { results: (query: string) => PickItem[] }): Promise<PickItem | undefined> {
    const items = options.results(this.searchQuery);
    this.picks.push(items);
    return Promise.resolve(this.searchWith(items));
  }
}
