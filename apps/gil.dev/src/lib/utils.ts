import { defaultTreeAdapter as tree, html as htmlConstants, parse, parseFragment, serialize, type DefaultTreeAdapterTypes } from "parse5";

const dateOptions: object = {
  year: "numeric",
  month: "long",
  day: "numeric",
};

export function formatPublishDate(publishDate: string | number | Date): string {
  return new Date(publishDate).toLocaleDateString("en-US", dateOptions);
}

type ParentNode = DefaultTreeAdapterTypes.ParentNode;
type ChildNode = DefaultTreeAdapterTypes.ChildNode;

function* descendants(parent: ParentNode): Generator<ChildNode> {
  for (const child of parent.childNodes) {
    yield child;
    if (tree.isElementNode(child)) yield* descendants(child);
  }
}

function textContent(parent: ParentNode): string {
  return Array.from(descendants(parent), (node) => tree.isTextNode(node) ? node.value : "").join("");
}

export function htmlFragmentText(html: string): string {
  return textContent(parseFragment(html));
}

function documentBody(document: DefaultTreeAdapterTypes.Document) {
  const html = document.childNodes.find((node) => tree.isElementNode(node) && node.tagName === "html");
  return html?.childNodes.find((node) => tree.isElementNode(node) && node.tagName === "body");
}

export function extractFirstImage(html: string): string | null {
  for (const node of descendants(parse(html))) {
    if (!tree.isElementNode(node) || node.tagName !== "img") continue;
    const src = node.attrs.find((attribute) => attribute.name === "src")?.value;
    if (!src) return null;
    try {
      new URL(src);
      return src;
    } catch {
      return null;
    }
  }
  return null;
}

export function generateDescription(html: string, maxLength = 155): string {
  const body = documentBody(parse(html));
  const text = (body && tree.isElementNode(body) ? textContent(body) : "").replace(/\s+/g, " ").trim();
  if (text.length <= maxLength) return text;
  const truncated = text.slice(0, maxLength);
  const lastSpace = truncated.lastIndexOf(" ");
  return (lastSpace > 0 ? truncated.slice(0, lastSpace) : truncated) + "…";
}

export function truncateHTML(html: string, slug: string): string {
  const body = documentBody(parse(html));
  if (!body || !tree.isElementNode(body)) return "";

  const media = Array.from(descendants(body)).filter(
    (node) => tree.isElementNode(node) && (node.tagName === "img" || node.tagName === "video"),
  );

  if (media.length > 1) {
    const [first, ...rest] = media;
    for (const node of rest) tree.detachNode(node);

    const parent = first.parentNode;
    if (parent) {
      const link = tree.createElement("a", htmlConstants.NS.HTML, [
        { name: "href", value: `/posts/${slug}` },
        { name: "style", value: "display: block; margin-top: 20px;" },
      ]);
      tree.insertText(link, "More...");
      const next = parent.childNodes[parent.childNodes.indexOf(first) + 1];
      if (next) tree.insertBefore(parent, link, next);
      else tree.appendChild(parent, link);
    }
  }

  return serialize(body);
}

// export function timeAgo(time: string | number | Date) {
//     switch (typeof time) {
//         case "number":
//             break;
//         case "string":
//             time = +new Date(time);
//             break;
//         case "object":
//             if (time.constructor === Date) time = time.getTime();
//             break;
//         default:
//             time = +new Date();
//     }
//     var time_formats = [
//         [60, "seconds", 1], // 60
//         [120, "1 minute ago", "1 minute from now"], // 60*2
//         [3600, "minutes", 60], // 60*60, 60
//         [7200, "1 hour ago", "1 hour from now"], // 60*60*2
//         [86400, "hours", 3600], // 60*60*24, 60*60
//         [172800, "Yesterday", "Tomorrow"], // 60*60*24*2
//         [604800, "days", 86400], // 60*60*24*7, 60*60*24
//         [1209600, "Last week", "Next week"], // 60*60*24*7*4*2
//         [2419200, "weeks", 604800], // 60*60*24*7*4, 60*60*24*7
//         [4838400, "Last month", "Next month"], // 60*60*24*7*4*2
//         [29030400, "months", 2419200], // 60*60*24*7*4*12, 60*60*24*7*4
//         [58060800, "Last year", "Next year"], // 60*60*24*7*4*12*2
//         [2903040000, "years", 29030400], // 60*60*24*7*4*12*100, 60*60*24*7*4*12
//         [5806080000, "Last century", "Next century"], // 60*60*24*7*4*12*100*2
//         [58060800000, "centuries", 2903040000], // 60*60*24*7*4*12*100*20, 60*60*24*7*4*12*100
//     ];
//     var seconds = (+new Date() - time) / 1000,
//         token = "ago",
//         list_choice = 1;

//     if (seconds == 0) {
//         return "Just now";
//     }
//     if (seconds < 0) {
//         seconds = Math.abs(seconds);
//         token = "from now";
//         list_choice = 2;
//     }
//     var i = 0,
//         format;
//     while ((format = time_formats[i++]))
//         if (seconds < format[0]) {
//             if (typeof format[2] == "string") return format[list_choice];
//             else
//                 return Math.floor(seconds / format[2]) + " " + format[1] + " " + token;
//         }
//     return time;
// }
