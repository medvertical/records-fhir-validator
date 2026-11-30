const fs = require('node:fs');
const { XmlDocument } = require('xmldoc');
const { UcumXmlDocument } = require('./source-cjs/ucumXmlDocument.node24.cjs');
const { UnitTables } = require('./source-cjs/unitTables.js');

// Only the import order comes from NLM; every value and attribute comes from 2.2.
const current = new XmlDocument(fs.readFileSync('../data/ucum-essence.xml', 'utf8'));
const previous = new XmlDocument(fs.readFileSync('../data/ucum-nlm-2.1-essence.xml', 'utf8'));
const position = new Map(previous.childrenNamed('unit').map((element, index) => [element.attr.Code, index]));
const units = current.childrenNamed('unit').map((element, index) => ({ element,
  position: position.get(element.attr.Code) ?? position.size + index }))
  .sort((left, right) => left.position - right.position).map(entry => entry.element);
const importer = UcumXmlDocument.getInstance();
importer.parsePrefixes(current.childrenNamed('prefix'));
importer.parseBaseUnits(current.childrenNamed('base-unit'));
importer.parseUnitStrings(units);
const table = UnitTables.getInstance();
const atoms = [...current.childrenNamed('base-unit'), ...units];
if (current.attr.version !== '2.2' || atoms.length !== 312 || current.childrenNamed('prefix').length !== 24
  || atoms.some(element => !table.getUnitByCode(element.attr.Code)) || table.getUnitByCode('Torr')) {
  throw new Error('UCUM 2.2 definition compilation is incomplete');
}
importer.writeJsonFile();
