import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Prisma } from '@prisma/client';
import ts from 'typescript';

const SOURCE_ROOT = join(__dirname, '..', 'src');

/** What of people a piece of code reaches, or how it puts one in touch with another. */
export type PersonRead =
  | 'people'
  | 'friendships'
  | 'presence'
  | 'sessions'
  | 'comments'
  | 'games'
  | 'notifications';

export interface PersonReader {
  /** `Class.method`, or the name of a function outside a class. */
  name: string;
  file: string;
  reads: PersonRead[];
  /** Whether it asks the rule of `src/visibility`, itself or through one of the ways to ask. */
  asks: boolean;
}

/**
 * What a list of games has to call: only these leave out the games of a creator the reader does not
 * see. Asking who works on one, or whom it credits, does not.
 */
const WAYS_TO_ASK_FOR_GAMES = new Set([
  'visibleTo',
  'visibleToSql',
  'publishedFor',
  'publishedForSql',
  'buildPublishedGamesWhere',
  'listedFor',
]);

/** The rule, and the methods that hand its answer on because their caller has to say what it shows. */
const WAYS_TO_ASK = new Set([
  ...WAYS_TO_ASK_FOR_GAMES,
  'ownedInSightOf',
  'visibleAmong',
  'canSee',
  'areFriends',
  'friendIdsOf',
  'friendshipsSeenBy',
  'sessionsReachableBy',
  'requestsSeenBy',
  'onlineFriendIds',
  'worksOn',
  'creditedTo',
  'toReleases',
]);

const READS = /^(find|count|groupBy|aggregate)/;

interface ModelRead {
  is: PersonRead;
  writesToo?: true;
}

/** The Prisma models that say something of a person, and what reaching each one is. */
const MODELS = new Map<string, ModelRead>([
  ['user', { is: 'people' }],
  ['friendship', { is: 'friendships', writesToo: true }],
  ['friendRequest', { is: 'friendships', writesToo: true }],
  ['gameSession', { is: 'sessions' }],
  ['workSession', { is: 'sessions' }],
  ['comment', { is: 'comments' }],
]);

/** The relations that lead to a person from another row: `author`, `host`, `collaborators`. */
const PERSON_RELATIONS = new Set(
  Prisma.dmmf.datamodel.models
    .flatMap((model) => model.fields)
    .filter((field) => field.type === Prisma.ModelName.User)
    .map((field) => field.name),
);

/** The tests of "on the hub": a list of games is one of their creators. */
const ON_THE_HUB = new Set(['PUBLISHED', 'PUBLISHED_SQL']);

const NOTIFIES = new Set(['createNotification', 'notifyBestEffort']);
const PRESENCE_READS = new Set(['get', 'countsByKind']);
/** A friendship decides what its caller shows or opens: who asks for one is a reader too. */
const FRIENDSHIP_READS = new Set(['areFriends', 'friendIdsOf']);
/** The same models, as raw SQL names their tables. */
const TABLES_IN_SQL = new RegExp(`"(${[...MODELS.keys()].join('|')})"`, 'i');

interface Unit {
  name: string;
  file: string;
  owner: string | null;
  body: ts.Node;
}

interface ParsedFile {
  units: Unit[];
  constants: Map<string, ts.Node>;
}

function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

/** Every method and top-level function, and every constant declared at the top of a file. */
function parse(file: string): ParsedFile {
  const source = ts.createSourceFile(
    file,
    readFileSync(join(SOURCE_ROOT, file), 'utf-8'),
    ts.ScriptTarget.Latest,
    true,
  );
  const units: Unit[] = [];
  const constants = new Map<string, ts.Node>();

  for (const statement of source.statements) {
    if (ts.isClassDeclaration(statement)) {
      const owner = statement.name?.text ?? file;
      for (const member of statement.members) {
        const name = member.name?.getText() ?? 'constructor';
        units.push({ name: `${owner}.${name}`, file, owner, body: member });
      }
    } else if (ts.isFunctionDeclaration(statement)) {
      units.push({ name: statement.name?.text ?? file, file, owner: null, body: statement });
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        const value = declaration.initializer;
        if (value && (ts.isArrowFunction(value) || ts.isFunctionExpression(value))) {
          units.push({ name: declaration.name.getText(), file, owner: null, body: value });
        } else if (value) {
          constants.set(declaration.name.getText(), value);
        }
      }
    }
  }

  return { units, constants };
}

/** Whether a select takes a person: `username: true`, `author: true`, `host: { select: … }`. */
function takesPerson(node: ts.Node): boolean {
  if (!ts.isPropertyAssignment(node)) {
    return false;
  }
  const name = node.name.getText();
  if (node.initializer.kind === ts.SyntaxKind.TrueKeyword) {
    return name === 'username' || PERSON_RELATIONS.has(name);
  }
  return (
    PERSON_RELATIONS.has(name) &&
    ts.isObjectLiteralExpression(node.initializer) &&
    node.initializer.properties.some((property) =>
      ['select', 'include'].includes(property.name?.getText() ?? ''),
    )
  );
}

/** The constants that select a person, themselves or through another one. */
function personSelects(constants: Map<string, ts.Node>): Set<string> {
  const selects = new Set<string>();
  for (let before = -1; before !== selects.size; ) {
    before = selects.size;
    for (const [name, value] of constants) {
      walk(value, (node) => {
        if (takesPerson(node) || (ts.isIdentifier(node) && selects.has(node.text))) {
          selects.add(name);
        }
      });
    }
  }
  return selects;
}

function readsOf(unit: Unit, selects: Set<string>, notifiers: Set<string>): Set<PersonRead> {
  const reads = new Set<PersonRead>();

  walk(unit.body, (node) => {
    if (takesPerson(node) || (ts.isIdentifier(node) && selects.has(node.text))) {
      reads.add('people');
    }
    if (ts.isIdentifier(node) && ON_THE_HUB.has(node.text)) {
      reads.add('games');
    }
    if (ts.isTaggedTemplateExpression(node) && TABLES_IN_SQL.test(node.template.getText())) {
      reads.add('people');
    }
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) {
      return;
    }

    const method = node.expression.name.text;
    const target = node.expression.expression;
    const receiver = ts.isPropertyAccessExpression(target) ? target.name.text : target.getText();
    const model = MODELS.get(receiver);
    if (model && (model.writesToo || READS.test(method))) {
      reads.add(model.is);
    }
    if (FRIENDSHIP_READS.has(method)) {
      reads.add('friendships');
    }
    if (NOTIFIES.has(method) || (receiver === 'this' && notifiers.has(`${unit.owner}.${method}`))) {
      reads.add('notifications');
    }
    const isPresence =
      /presence(Service)?$/i.test(receiver) ||
      (receiver === 'this' && unit.owner === 'PresenceService');
    if (isPresence && PRESENCE_READS.has(method)) {
      reads.add('presence');
    }
    if (method === 'fanOut' || method === 'sendPresenceToUser') {
      reads.add('presence');
    }
  });

  return reads;
}

function asksTheRule(unit: Unit, reads: PersonRead[]): boolean {
  const ways = reads.includes('games') ? WAYS_TO_ASK_FOR_GAMES : WAYS_TO_ASK;
  let asks = false;
  walk(unit.body, (node) => {
    if (ts.isCallExpression(node)) {
      const callee = ts.isPropertyAccessExpression(node.expression)
        ? node.expression.name
        : node.expression;
      asks ||= ways.has(callee.getText());
    }
  });
  return asks;
}

/**
 * Every method and function of `src/` that reads people, what they do, wrote or published, or that
 * puts something in someone's bell. It reads the source and follows no call: a method that hands
 * on what another one read is not listed, the one that read it is.
 */
export function personReaders(): PersonReader[] {
  const files = globSync('**/*.ts', { cwd: SOURCE_ROOT })
    .filter((file) => !/\.(spec|dto|module)\.ts$/.test(file))
    .sort();
  const parsed = files.map(parse);
  const units = parsed.flatMap((file) => file.units);
  const selects = personSelects(new Map(parsed.flatMap((file) => [...file.constants])));

  // A service often wraps the call in a `notify` of its own: whoever calls that one notifies too.
  const notifiers = new Set<string>();
  for (let before = -1; before !== notifiers.size; ) {
    before = notifiers.size;
    for (const unit of units) {
      if (readsOf(unit, selects, notifiers).has('notifications')) {
        notifiers.add(unit.name);
      }
    }
  }

  return units.flatMap((unit) => {
    const reads = [...readsOf(unit, selects, notifiers)].sort();
    return reads.length > 0
      ? [{ name: unit.name, file: unit.file, reads, asks: asksTheRule(unit, reads) }]
      : [];
  });
}

const filesMatching = (pattern: RegExp): string[] =>
  globSync('**/*.ts', { cwd: SOURCE_ROOT })
    .filter((file) => !file.endsWith('.spec.ts'))
    .filter((file) => pattern.test(readFileSync(join(SOURCE_ROOT, file), 'utf-8')))
    .sort();

/** Files of `src/` that reach the table of blocks. */
export const filesNamingBlocks = (): string[] =>
  filesMatching(
    /\buserBlock\b|\bblocksMade\b|\bblocksReceived\b|\baddedWhileBlocked\b|"UserBlock"/,
  );

const MEMBER_TEST = /\bcollaborators(:\s*\{\s*some\b|\??\.(some|find|includes)\()/;

/** Every method and function of `src/` that looks for one person among those added to a project. */
export const lookupsOfMember = (): string[] =>
  globSync('**/*.ts', { cwd: SOURCE_ROOT })
    .filter((file) => !file.endsWith('.spec.ts'))
    .flatMap((file) => parse(file).units)
    .filter((unit) => MEMBER_TEST.test(unit.body.getText()))
    .map((unit) => unit.name)
    .sort();

/** Files of `src/`, beyond the service that writes blocks and its module, that could make or lift one. */
export const callersOfBlocks = (): string[] =>
  filesMatching(/\bBlocksService\b/).filter(
    (file) => !['visibility/blocks.service.ts', 'visibility/visibility.module.ts'].includes(file),
  );
