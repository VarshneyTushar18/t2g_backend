import fs from "fs";
import path from "path";

const root = path.join(process.cwd(), "src/modules");
const srcDir = path.join(root, "blog-2.0");
const outDir = path.join(root, "ecomm-guru");
fs.mkdirSync(outDir, { recursive: true });

function rep(s) {
  const pairs = [
    [/blog_2_0/g, "ecomm_guru"],
    [/blog-2\.0/g, "ecomm-guru"],
    [/Blog20/g, "EcommGuru"],
    [/blog20/g, "ecommGuru"],
    [/Bright CRM/g, "Ecommerce Guru"],
    [/mailerlite/g, "wordpress"],
    [/MailerLite/g, "WordPress"],
    [/ready_for_mailerlite/g, "ready_for_wordpress"],
    [/Bright CRM Team/g, "Ecommerce Guru Team"],
  ];
  for (const [a, b] of pairs) s = s.replace(a, b);
  return s;
}

function post(s) {
  return s
    .replace(/blog20\.mailerliteBot\.js/g, "./ecommGuru.wordpress.js")
    .replace(/blog20\.siteContext\.js/g, "./ecommGuru.siteContext.js")
    .replace(/pushDraftToMailerLite/g, "pushDraftToWordPress")
    .replace(/runMailerLitePushInBackground/g, "runWordPressPushInBackground")
    .replace(/mailerlite_bot_enabled/g, "wordpress_api_ready")
    .replace(
      /mailerlite_allow_direct_publish/g,
      "wordpress_allow_direct_publish",
    )
    .replace(/create_bright_crm_blog_draft/g, "create_ecomm_guru_blog_draft")
    .replace(/createBlog20AgentTools/g, "createEcommGuruAgentTools")
    .replace(/requestBlog20DraftApproval/g, "requestEcommGuruDraftApproval")
    .replace(/sendTestBlog20ApprovalEmail/g, "sendTestEcommGuruApprovalEmail")
    .replace(/handleBlog20SignedAction/g, "handleEcommGuruSignedAction")
    .replace(
      /regenerateBlog20DraftFromFeedback/g,
      "regenerateEcommGuruDraftFromFeedback",
    )
    .replace(/buildClientSiteContextBlock/g, "buildEcommGuruSiteContextBlock")
    .replace(/project === "ecomm_guru"/g, 'project === "ecomm_guru_blogs"')
    .replace(/AGENT_TYPE = "ecomm_guru"/g, 'AGENT_TYPE = "ecomm_guru_blogs"')
    .replace(/GUIDELINES_ID = 2/g, "GUIDELINES_ID = 3")
    .replace(/No Blog-2\.0/g, "No E-comm Guru Blogs")
    .replace(/ecomm_guru_blogs_drafts/g, "ecomm_guru_drafts")
    .replace(/ecomm_guru_blogs_draft_approvals/g, "ecomm_guru_draft_approvals")
    .replace(/ecomm_guru_blogs_settings/g, "ecomm_guru_settings");
}

const files = {
  "blog20.drafts.model.js": "ecommGuru.drafts.model.js",
  "blog20.approval.service.js": "ecommGuru.approval.service.js",
  "blog20.approval.revision.js": "ecommGuru.approval.revision.js",
  "blog20.agent.service.js": "ecommGuru.agent.service.js",
  "blog20.agent.controller.js": "ecommGuru.agent.controller.js",
  "blog20.agent.routes.js": "ecommGuru.agent.routes.js",
  "blog20.tools.js": "ecommGuru.tools.js",
};

for (const [src, dest] of Object.entries(files)) {
  let s = fs.readFileSync(path.join(srcDir, src), "utf8");
  s = post(rep(s));
  fs.writeFileSync(path.join(outDir, dest), s);
}

console.log("generated", Object.keys(files).length, "files");