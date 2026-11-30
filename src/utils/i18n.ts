/**
 * Unified Industrial B2B Bilingual Dictionary (EN / AR) for NASEER Universal CAE Studio.
 */

export type StudioLocale = 'en' | 'ar';

export interface StudioTranslations {
  menuProject: string;
  menuTools: string;
  menuExport: string;
  menuInfrastructure: string;
  newProject: string;
  projectsLibrary: string;
  importFiles: string;
  saveToLibrary: string;
  workflowGuide: string;
  closeProject: string;
  ductWizard: string;
  meshGenerator: string;
  materialsDb: string;
  parametricSweep: string;
  exportWord: string;
  exportHtml: string;
  exportLatex: string;
  exportCsv: string;
  printReport: string;
  solverZip: string;
  hpcCluster: string;
  enterpriseConsole: string;
  runSimulation: string;
  cancelSimulation: string;
  readOnlyViewer: string;
  backToViewport: string;
  stepGeometry: string;
  stepMesh: string;
  stepPhysics: string;
  stepBoundaries: string;
  stepContacts: string;
  stepSolution: string;
  stepPost: string;
  reportTitleIndustrial: string;
  reportTitleAcademic: string;
  propertiesHeader: string;
  domainModelSelection: string;
  resultViews: string;
  contoursVectors: string;
  validationVv20: string;
  dataTables: string;
  certifiedReport: string;
  enterpriseTitle: string;
  enterpriseSubtitle: string;
  tabIdentity: string;
  tabMetering: string;
  tabStorage: string;
  tabOrchestration: string;
  tabAudit: string;
  signOut: string;
  resetPassword: string;
  projectsHubTitle: string;
  projectsHubSubtitle: string;
  workspaceStorageQuota: string;
  projectsCountSuffix: string;
}

export const STUDIO_I18N: Record<StudioLocale, StudioTranslations> = {
  en: {
    menuProject: 'Project',
    menuTools: 'Tools',
    menuExport: 'Export',
    menuInfrastructure: 'Infrastructure',
    newProject: 'New Project…',
    projectsLibrary: 'Projects Library',
    importFiles: 'Import CAD / Case…',
    saveToLibrary: 'Save Revision',
    workflowGuide: 'Workflow Guide',
    closeProject: 'Close Project',
    ductWizard: 'Duct & Nanofluid Wizard',
    meshGenerator: 'Mesh Generator',
    materialsDb: 'Materials Database',
    parametricSweep: 'Parametric Sweep (DOE)',
    exportWord: 'Engineering Report (.doc)',
    exportHtml: 'Design Verification HTML',
    exportLatex: 'Technical LaTeX (.tex)',
    exportCsv: 'Simulation Data (.csv)',
    printReport: 'Print Report',
    solverZip: 'Solver Deck & VTK (.zip)',
    hpcCluster: 'HPC Cluster & Workers',
    enterpriseConsole: 'Enterprise RBAC, Quotas & Billing',
    runSimulation: 'Run Simulation',
    cancelSimulation: 'Cancel',
    readOnlyViewer: 'Viewer (Read-Only)',
    backToViewport: 'Back to 3D Viewport',
    stepGeometry: '1. Geometry',
    stepMesh: '2. Mesh & Sizing',
    stepPhysics: '3. Physics & Materials',
    stepBoundaries: '4. Boundary Conditions',
    stepContacts: '5. Contacts & Interfaces',
    stepSolution: '6. Solution Controls',
    stepPost: '7. Results & Post',
    reportTitleIndustrial: 'Certified Engineering Simulation & Design Verification Report',
    reportTitleAcademic: 'Academic Research Monograph (Optional Format)',
    propertiesHeader: 'Properties',
    domainModelSelection: 'Domain & Model Selection',
    resultViews: 'Result Views',
    contoursVectors: 'Contours & Vectors',
    validationVv20: 'Validation (ASME V&V 20)',
    dataTables: 'Data Tables',
    certifiedReport: 'Certified Report',
    enterpriseTitle: 'Enterprise Security, Core-Hours Metering & Cloud Orchestration',
    enterpriseSubtitle: 'Multi-Tenant RBAC · Scrypt + HS256 Auth · SHA-256 Audit Ledger · S3/MinIO · K8s & Slurm HPC',
    tabIdentity: 'Identity & RBAC',
    tabMetering: 'Quotas, Core-Hours & Queue',
    tabStorage: 'S3 / MinIO Storage',
    tabOrchestration: 'K8s, Slurm & CI/CD',
    tabAudit: 'Audit Trail',
    signOut: 'Sign Out',
    resetPassword: 'Reset Pwd',
    projectsHubTitle: 'Enterprise Projects & V&V Hub',
    projectsHubSubtitle: 'Multi-tenant database persistence · Non-destructive revision lineage · SHA-256 signed .naseer.zip bundles',
    workspaceStorageQuota: 'Workspace Storage Quota',
    projectsCountSuffix: 'projects',
  },
  ar: {
    menuProject: 'المشروع',
    menuTools: 'الأدوات الهندسية',
    menuExport: 'التصدير والتقارير',
    menuInfrastructure: 'البنية السحابية',
    newProject: 'مشروع هندسي جديد…',
    projectsLibrary: 'مكتبة المشاريع',
    importFiles: 'استيراد CAD / ملفات…',
    saveToLibrary: 'حفظ مراجعة جديدة',
    workflowGuide: 'دليل دورة العمل',
    closeProject: 'إغلاق المشروع',
    ductWizard: 'معالج القنوات والموائع',
    meshGenerator: 'مولد الشبيكات (Gmsh)',
    materialsDb: 'قاعدة بيانات المواد',
    parametricSweep: 'الدراسة البارامترية (DOE)',
    exportWord: 'تقرير هندسي معتمد (Word)',
    exportHtml: 'تقرير التحقق الصناعي (HTML)',
    exportLatex: 'تقرير فني (LaTeX)',
    exportCsv: 'بيانات المحاكاة (CSV)',
    printReport: 'طباعة التقرير',
    solverZip: 'حزمة المحلل و VTK (.zip)',
    hpcCluster: 'عنقود الحوسبة (HPC)',
    enterpriseConsole: 'إدارة المؤسسة والحصص والفوترة',
    runSimulation: 'تشغيل المحاكاة',
    cancelSimulation: 'إيقاف',
    readOnlyViewer: 'مشاهد (للقراءة فقط)',
    backToViewport: 'العودة للعارض ثلاثي الأبعاد',
    stepGeometry: '1. الهندسة (CAD)',
    stepMesh: '2. الشبكة والتحجيم',
    stepPhysics: '3. الفيزياء والمواد',
    stepBoundaries: '4. الشروط الحدية',
    stepContacts: '5. التلامس والواجهات',
    stepSolution: '6. إعدادات الحل',
    stepPost: '7. النتائج والتحليل',
    reportTitleIndustrial: 'تقرير المحاكاة الهندسية والتحقق التصميمي المعتمد (ASME V&V 20)',
    reportTitleAcademic: 'نسخة التقرير الأكاديمي والبحثي (تنسيق اختياري)',
    propertiesHeader: 'الخصائص والإعدادات',
    domainModelSelection: 'تحديد المجال ونوع التحليل',
    resultViews: 'عروض النتائج والتقارير',
    contoursVectors: 'الكنتور والمتجهات 3D',
    validationVv20: 'التحقق القياسي (ASME V&V 20)',
    dataTables: 'جداول البيانات الرقمية',
    certifiedReport: 'التقرير الهندسي المعتمد',
    enterpriseTitle: 'أمان المؤسسة، عداد Core-Hours وتنسيق السحابة',
    enterpriseSubtitle: 'صلاحيات RBAC متعددة المستأجرين · تشفير Scrypt + JWT · سجل تدقيق SHA-256 · تخزين S3/MinIO',
    tabIdentity: 'الهوية والصلاحيات',
    tabMetering: 'الحصص و Core-Hours والصف',
    tabStorage: 'تخزين S3 / MinIO',
    tabOrchestration: 'Kubernetes و Slurm و CI/CD',
    tabAudit: 'سجل التدقيق',
    signOut: 'تسجيل الخروج',
    resetPassword: 'تعيين كلمة مرور',
    projectsHubTitle: 'إدارة المشاريع السحابية وسجل المراجعات (Enterprise Projects & V&V Hub)',
    projectsHubSubtitle: 'حفظ مؤسسي متعدد المستأجرين في قاعدة البيانات + تتبع الإصدارات غير التدميري + حزم .naseer.zip الموقّعة بـ SHA-256',
    workspaceStorageQuota: 'حصة تخزين مساحة العمل',
    projectsCountSuffix: 'مشروع',
  },
};
