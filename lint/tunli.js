/** Project rules for oxlint. `braces` enforces the rule from CODE_GUIDELINES.md. */

const isScalarLiteral = node => {
  const literal = node.type === 'UnaryExpression' && node.operator === '-' ? node.argument : node
  return literal.type === 'Literal'
    && (literal.raw === 'null' || ['boolean', 'number', 'string', 'bigint'].includes(typeof literal.value))
}

const leavesWithLiteral = node => {
  if (node.type === 'ContinueStatement') return true
  if (node.type !== 'ReturnStatement') return false
  return node.argument === null || isScalarLiteral(node.argument)
}

const braces = {
  meta: {
    type: 'suggestion',
    messages: {missing: 'Wrap the body of `{{keyword}}` in braces (see CODE_GUIDELINES.md).'},
  },
  create(context) {
    const report = (node, keyword) => context.report({node, messageId: 'missing', data: {keyword}})
    return {
      IfStatement(node) {
        const {consequent, alternate, parent} = node
        const isElseIf = parent.type === 'IfStatement' && parent.alternate?.range[0] === node.range[0]
        const isException = !alternate && !isElseIf
          && node.loc.start.line === node.loc.end.line
          && leavesWithLiteral(consequent)

        if (consequent.type !== 'BlockStatement' && !isException) {
          report(consequent, 'if')
        }
        if (alternate && alternate.type !== 'BlockStatement' && alternate.type !== 'IfStatement') {
          report(alternate, 'else')
        }
      },
    }
  },
}

const noReturnUndefined = {
  meta: {
    type: 'suggestion',
    messages: {useless: 'Use a bare `return` instead of `return undefined`.'},
  },
  create(context) {
    return {
      ReturnStatement(node) {
        if (node.argument?.type === 'Identifier' && node.argument.name === 'undefined') {
          context.report({node, messageId: 'useless'})
        }
      },
    }
  },
}

export default {
  meta: {name: 'tunli'},
  rules: {braces, 'no-return-undefined': noReturnUndefined},
}
