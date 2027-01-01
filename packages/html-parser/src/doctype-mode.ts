import type { DocumentMode, DocumentTypeData } from "@browser-engine/ir";

const quirksPublicIds = new Set([
  "-//w3o//dtd w3 html strict 3.0//en//",
  "-/w3c/dtd html 4.0 transitional/en",
  "html",
]);

const quirksPublicPrefixes = [
  "+//silmaril//dtd html pro v0r11 19970101//",
  "-//as//dtd html 3.0 aswedit + extensions//",
  "-//advasoft ltd//dtd html 3.0 aswedit + extensions//",
  "-//ietf//dtd html 2.0 level 1//",
  "-//ietf//dtd html 2.0 level 2//",
  "-//ietf//dtd html 2.0 strict level 1//",
  "-//ietf//dtd html 2.0 strict level 2//",
  "-//ietf//dtd html 2.0 strict//",
  "-//ietf//dtd html 2.0//",
  "-//ietf//dtd html 2.1e//",
  "-//ietf//dtd html 3.0//",
  "-//ietf//dtd html 3.2 final//",
  "-//ietf//dtd html 3.2//",
  "-//ietf//dtd html 3//",
  "-//ietf//dtd html level 0//",
  "-//ietf//dtd html level 1//",
  "-//ietf//dtd html level 2//",
  "-//ietf//dtd html level 3//",
  "-//ietf//dtd html strict level 0//",
  "-//ietf//dtd html strict level 1//",
  "-//ietf//dtd html strict level 2//",
  "-//ietf//dtd html strict level 3//",
  "-//ietf//dtd html strict//",
  "-//ietf//dtd html//",
  "-//metrius//dtd metrius presentational//",
  "-//microsoft//dtd internet explorer 2.0 html strict//",
  "-//microsoft//dtd internet explorer 2.0 html//",
  "-//microsoft//dtd internet explorer 2.0 tables//",
  "-//microsoft//dtd internet explorer 3.0 html strict//",
  "-//microsoft//dtd internet explorer 3.0 html//",
  "-//microsoft//dtd internet explorer 3.0 tables//",
  "-//netscape comm. corp.//dtd html//",
  "-//netscape comm. corp.//dtd strict html//",
  "-//o'reilly and associates//dtd html 2.0//",
  "-//o'reilly and associates//dtd html extended 1.0//",
  "-//o'reilly and associates//dtd html extended relaxed 1.0//",
  "-//sq//dtd html 2.0 hotmetal + extensions//",
  "-//softquad software//dtd hotmetal pro 6.0::19990601::extensions to html 4.0//",
  "-//softquad//dtd hotmetal pro 4.0::19971010::extensions to html 4.0//",
  "-//spyglass//dtd html 2.0 extended//",
  "-//sun microsystems corp.//dtd hotjava html//",
  "-//sun microsystems corp.//dtd hotjava strict html//",
  "-//w3c//dtd html 3 1995-03-24//",
  "-//w3c//dtd html 3.2 draft//",
  "-//w3c//dtd html 3.2 final//",
  "-//w3c//dtd html 3.2//",
  "-//w3c//dtd html 3.2s draft//",
  "-//w3c//dtd html 4.0 frameset//",
  "-//w3c//dtd html 4.0 transitional//",
  "-//w3c//dtd html experimental 19960712//",
  "-//w3c//dtd html experimental 970421//",
  "-//w3c//dtd w3 html//",
  "-//w3o//dtd w3 html 3.0//",
  "-//webtechs//dtd mozilla html 2.0//",
  "-//webtechs//dtd mozilla html//",
];

const trimWhitespace = (value: string): string => value.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, "");
const leadingIdentifier = /^(?:"([^"]*)"|'([^']*)')/;
const quirksSystemId = "http://www.ibm.com/data/dtd/v11/ibmxhtml1-transitional.dtd";

function documentTypeInfo(raw: string): { readonly value: DocumentTypeData; readonly wellFormed: boolean } {
  const body = trimWhitespace(raw.slice(7)).replaceAll("\0", "\ufffd");
  const name = /^[^\t\n\f\r ]+/.exec(body)?.[0] ?? "";
  const identifiers = trimWhitespace(body.slice(name.length));
  const keyword = /^(public|system)/i.exec(identifiers)?.[0]?.toLowerCase();
  const values = keyword === undefined ? "" : trimWhitespace(identifiers.slice(keyword.length));
  const first = leadingIdentifier.exec(values);
  const firstValue = first?.[1] ?? first?.[2] ?? "";
  const rest = keyword === "public" && first !== null ? trimWhitespace(values.slice(first[0].length)) : "";
  const second = leadingIdentifier.exec(rest);
  return {
    value: {
      name: name.replace(/[A-Z]/g, (letter) => letter.toLowerCase()),
      publicId: keyword === "public" ? firstValue : "",
      systemId: keyword === "system" ? firstValue : second?.[1] ?? second?.[2] ?? "",
    },
    wellFormed: identifiers === "" || first !== null && (rest === "" || second !== null),
  };
}

export function parseDocumentType(raw: string): DocumentTypeData {
  return documentTypeInfo(raw).value;
}

export function serializeDocumentType(type: DocumentTypeData | undefined): string {
  if (type === undefined) return "";
  const quoted = (value: string): string => value.includes('"') ? `'${value}'` : `"${value}"`;
  let identifiers = "";
  if (type.publicId !== "") {
    identifiers = ` PUBLIC ${quoted(type.publicId)}${type.systemId === "" ? "" : ` ${quoted(type.systemId)}`}`;
  } else if (type.systemId !== "") identifiers = ` SYSTEM ${quoted(type.systemId)}`;
  return `<!DOCTYPE ${type.name}${identifiers}>`;
}

export function classifyDoctype(raw: string, closed: boolean): DocumentMode {
  const { value, wellFormed } = documentTypeInfo(raw);
  if (!closed || !wellFormed || value.name !== "html") return "quirks";
  const publicId = value.publicId.toLowerCase();
  const systemId = value.systemId.toLowerCase();
  if (publicId !== "") {
    if (systemId === quirksSystemId || quirksPublicIds.has(publicId) ||
        quirksPublicPrefixes.some((prefix) => publicId.startsWith(prefix))) return "quirks";
    if (/^-\/\/w3c\/\/dtd html 4\.01 (frameset|transitional)\/\//.test(publicId)) {
      return systemId === "" ? "quirks" : "limited-quirks";
    }
    if (/^-\/\/w3c\/\/dtd xhtml 1\.0 (frameset|transitional)\/\//.test(publicId)) return "limited-quirks";
  }
  return systemId === quirksSystemId ? "quirks" : "no-quirks";
}
