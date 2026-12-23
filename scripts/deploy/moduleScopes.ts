import ts from "typescript";

/**
 * Which declaration a name in a compiled module means, and what values that
 * variable may hold. moduleFacts.ts uses it to see through another name:
 * `const row = TABLE[key]; row.count++` changes `TABLE`.
 */

/** What a variable was given, somewhere in the file. */
export interface Source {
	value: ts.Expression;
	/** The variable holds something inside `value`, not `value` itself. */
	inside: boolean;
}

export type Declaration = ts.VariableDeclaration | ts.BindingElement | ts.ParameterDeclaration | ts.FunctionDeclaration | ts.ClassDeclaration;

export function isFunction(node: ts.Node): node is ts.FunctionLikeDeclaration {
	return (
		ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) ||
		ts.isMethodDeclaration(node) || ts.isConstructorDeclaration(node) || ts.isAccessor(node)
	);
}

/** The function a node is in, or null at the top of the file. */
export function functionAround(node: ts.Node): ts.FunctionLikeDeclaration | null {
	for (let at = node.parent; at; at = at.parent) if (isFunction(at)) return at;
	return null;
}

/** The variable or parameter a name in `{ name }` is taken from; else the declaration itself. */
export function declarationOf(declaration: Declaration): Declaration {
	let at: ts.Node = declaration;
	while (ts.isBindingElement(at) || ts.isObjectBindingPattern(at) || ts.isArrayBindingPattern(at)) at = at.parent;
	return at as Declaration;
}

const opensScope = (node: ts.Node) =>
	isFunction(node) || ts.isBlock(node) || ts.isSourceFile(node) || ts.isCaseBlock(node) || ts.isCatchClause(node) ||
	ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node);

export class Scopes {
	private names = new Map<ts.Node, Map<string, Declaration>>();
	private given = new Map<Declaration, Source[]>();

	constructor(file: ts.SourceFile) {
		const declare = (name: ts.BindingName, declaration: Declaration, scope: ts.Node) => {
			if (ts.isIdentifier(name)) {
				let names = this.names.get(scope);
				if (!names) this.names.set(scope, (names = new Map()));
				names.set(name.text, declaration);
				return;
			}
			for (const element of name.elements) if (ts.isBindingElement(element)) declare(element.name, element, scope);
		};
		const collect = (node: ts.Node, scope: ts.Node) => {
			if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name) declare(node.name, node, scope);
			if (ts.isVariableDeclaration(node)) declare(node.name, node, scope);
			if (ts.isParameter(node)) declare(node.name, node, scope);
			const inner = opensScope(node) ? node : scope;
			ts.forEachChild(node, (child) => collect(child, inner));
		};
		collect(file, file);
		const assigned = (node: ts.Node) => {
			if (ts.isBinaryExpression(node) && ts.isIdentifier(node.left) && ASSIGNS_VALUE.has(node.operatorToken.kind)) {
				const to = this.find(node.left);
				if (to) this.give(to, { value: node.right, inside: false });
			}
			ts.forEachChild(node, assigned);
		};
		assigned(file);
	}

	private give(to: Declaration, source: Source) {
		const before = this.given.get(to);
		if (before) before.push(source);
		else this.given.set(to, [source]);
	}

	/** What `name` means where it stands, or null when the file does not declare it. */
	find(name: ts.Identifier): Declaration | null {
		for (let at: ts.Node = name; at; at = at.parent) {
			const found = this.names.get(at)?.get(name.text);
			if (found) return found;
		}
		return null;
	}

	/** Every value a variable is given: where it is declared, and later. */
	sources(declaration: Declaration): Source[] {
		const later = this.given.get(declaration) ?? [];
		if (ts.isFunctionDeclaration(declaration) || ts.isClassDeclaration(declaration)) return later;
		if (ts.isBindingElement(declaration)) {
			const from = this.sources(declarationOf(declaration)).map(({ value }) => ({ value, inside: true }));
			return [...from, ...later];
		}
		const own = declaration.initializer ? [{ value: declaration.initializer, inside: false }] : [];
		// `for (const row of TABLE)`
		const loop = declaration.parent?.parent;
		if (ts.isVariableDeclaration(declaration) && loop && ts.isForOfStatement(loop)) own.push({ value: loop.expression, inside: true });
		// `TABLE.forEach((row) => ...)`
		if (ts.isParameter(declaration)) {
			const call = declaration.parent.parent;
			if (call && ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression)) {
				own.push({ value: call.expression.expression, inside: true });
			}
		}
		return [...own, ...later];
	}
}

const ASSIGNS_VALUE = new Set([
	ts.SyntaxKind.EqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken,
	ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken,
]);
