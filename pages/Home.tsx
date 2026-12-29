import React, { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { CurveDivider, DepthRuler } from '../components/LogMotifs';

const slides = [
  {
    image: '/oil-assets/login-background.png',
    title: '油气数据智能标注与模型作业平台',
    description: '面向油气勘探开发场景，建设统一、可信、可持续演进的专业数据与模型作业平台。',
  },
  {
    image: '/oil-assets/hero-platform.jpg',
    title: '贯通数据治理、专业标注与模型应用',
    description: '让油气专业数据在规范流程中沉淀为高质量样本，并转化为可靠的模型能力。',
  },
  {
    image: '/oil-assets/carousel-two.jpg',
    title: '服务油气勘探开发专业场景',
    description: '围绕测井、地震与储层研究，提供清晰、稳定、高效的数字化作业支撑。',
  },
  {
    image: '/oil-assets/carousel-three.jpg',
    title: '甲方组织建设，乙方研发支持',
    description: '甲乙双方围绕油气数据治理、智能标注与模型应用开展项目协作。',
  },
];

const gallery = [
  ['/oil-assets/img1.png', '海上油气生产平台'],
  ['/oil-assets/img2.png', '海上钻井作业场景'],
  ['/oil-assets/img3.png', '海上平台夜间作业'],
  ['/oil-assets/img4.png', '海洋油气设施集群'],
];

const servicePanels = [
  {
    title: '数据与样本治理',
    description: '统一管理单井、地震及地震数据标注结果，形成清晰、规范、可追溯的数据资产体系。',
    image: '/oil-assets/hero-platform.jpg',
  },
  {
    title: '专业数据标注',
    description: '围绕井段、岩性与地震相开展专业标注，持续沉淀高质量训练样本。',
    image: '/oil-assets/carousel-two.jpg',
  },
  {
    title: '模型训练、评估与服务监控',
    description: '集中管理训练实验、指标评估、模型版本、在线推理与运行监控。',
    image: '/oil-assets/carousel-three.jpg',
  },
];

const scenarios = [
  {
    title: '单井相与岩性解释',
    description: '融合测井曲线与专业解释成果，支持井段级样本构建和岩性识别。',
    image: '/oil-assets/img2.png',
  },
  {
    title: '地震相智能识别',
    description: '组织地震切片和三维数据标注任务，支撑地震相模型训练与验证。',
    image: '/oil-assets/img3.png',
  },
  {
    title: '储层分类与模型验证',
    description: '统一评估模型指标、版本与推理表现，为储层研究提供可靠依据。',
    image: '/oil-assets/img4.png',
  },
];

const Home: React.FC = () => {
  const [currentSlide, setCurrentSlide] = useState(0);
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    if (paused) return undefined;
    const timer = window.setInterval(() => {
      setCurrentSlide((index) => (index + 1) % slides.length);
    }, 6000);
    return () => window.clearInterval(timer);
  }, [paused]);

  const showPrevious = (): void => {
    setCurrentSlide((index) => (index - 1 + slides.length) % slides.length);
  };

  const showNext = (): void => {
    setCurrentSlide((index) => (index + 1) % slides.length);
  };

  return (
    <div className="home-site overflow-hidden bg-white text-oil-ink">
      <section
        className="relative h-[620px] overflow-hidden bg-oil-deep"
        aria-roledescription="轮播图"
        aria-label="平台介绍"
        onMouseEnter={() => setPaused(true)}
        onMouseLeave={() => setPaused(false)}
        onFocusCapture={() => setPaused(true)}
        onBlurCapture={() => setPaused(false)}
      >
        {slides.map((slide, index) => (
          <img
            key={slide.image}
            src={slide.image}
            alt=""
            aria-hidden="true"
            className={`absolute inset-0 h-full w-full object-cover transition-opacity duration-700 ${
              index === currentSlide ? 'opacity-100' : 'opacity-0'
            }`}
          />
        ))}
        <div className="absolute inset-0 bg-black/60" />

        <div className="relative z-10 mx-auto flex h-full w-full max-w-[1120px] items-center px-10 text-white">
          <div className="max-w-[850px] pb-4" aria-live="polite">
            <h1 className="text-[46px] font-bold leading-[1.35] tracking-normal">
              {slides[currentSlide].title}
            </h1>
            <p className="mt-7 max-w-[720px] text-base font-normal leading-8 text-white/90">
              {slides[currentSlide].description}
            </p>
            <a
              href="#platform-introduction"
              className="mt-8 inline-block bg-oil-red px-10 py-3.5 text-base font-semibold text-white transition-colors hover:bg-oil-red-dark focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-oil-gold"
            >
              了解平台
            </a>
          </div>
        </div>

        <button
          type="button"
          onClick={showPrevious}
          aria-label="上一张"
          className="absolute left-7 top-1/2 z-20 flex h-16 w-12 -translate-y-1/2 items-center justify-center text-white transition-colors hover:bg-black/25 focus-visible:outline focus-visible:outline-2 focus-visible:outline-oil-gold"
        >
          <ChevronLeft size={54} strokeWidth={1.4} />
        </button>
        <button
          type="button"
          onClick={showNext}
          aria-label="下一张"
          className="absolute right-7 top-1/2 z-20 flex h-16 w-12 -translate-y-1/2 items-center justify-center text-white transition-colors hover:bg-black/25 focus-visible:outline focus-visible:outline-2 focus-visible:outline-oil-gold"
        >
          <ChevronRight size={54} strokeWidth={1.4} />
        </button>
      </section>

      <section id="platform-introduction" className="relative bg-white py-20">
        <DepthRuler className="absolute left-10 top-20 bottom-20 hidden lg:block" />
        <div className="mx-auto grid max-w-[1120px] grid-cols-[320px_1fr] gap-16 px-10">
          <h2 className="text-[36px] font-bold leading-[1.3] text-black">
            面向油气勘探开发的智能作业平台
          </h2>
          <div className="flex items-center">
            <div>
              <p className="text-lg font-semibold leading-8 text-black">油气数据智能标注与模型作业平台</p>
              <p className="mt-4 max-w-[700px] text-base font-medium leading-8 text-[#6c6c6c]">
                面向油气勘探开发场景，统一承载数据治理、专业标注、模型训练、评估、版本管理、在线推理与运行监控，推动测井解释成果、沉积相认识与地质业务知识在统一作业流程中高效协同。
              </p>
            </div>
          </div>
        </div>
      </section>

      <CurveDivider variant="mono" className="bg-white px-10" />

      <section aria-label="油气工业场景" className="flex w-full justify-between gap-[1.3%] bg-white">
        {gallery.map(([image, alt]) => (
          <figure key={image} className="relative w-[24%] overflow-hidden">
            <img src={image} alt={alt} className="aspect-[1.075] h-full w-full object-cover" />
          </figure>
        ))}
      </section>

      <section className="mt-7 grid grid-cols-2 bg-white">
        <div className="oil-log-grid relative flex min-h-[330px] items-center justify-center border-y border-oil-border px-12 py-14">
          <div className="max-w-[405px]">
            <h2 className="text-[44px] font-bold leading-[1.25] text-black">平台核心能力</h2>
            <p className="mt-5 text-base font-medium leading-8 text-[#6c6c6c]">
              从专业数据进入平台，到样本沉淀、模型训练、效果评估和稳定服务，形成完整、规范的油气智能作业流程。
            </p>
          </div>
        </div>

        {servicePanels.map((panel) => (
          <article key={panel.title} className="relative min-h-[330px] overflow-hidden">
            <img src={panel.image} alt="" aria-hidden="true" className="absolute inset-0 h-full w-full object-cover" />
            <div className="absolute inset-0 bg-black/60" />
            <div className="relative z-10 flex min-h-[330px] items-center justify-center px-12 py-14 text-white">
              <div className="w-full max-w-[480px]">
                <h3 className="text-[32px] font-bold leading-[1.35]">{panel.title}</h3>
                <p className="mt-5 max-w-[440px] text-base leading-8 text-white/90">{panel.description}</p>
              </div>
            </div>
          </article>
        ))}
      </section>

      <section className="relative bg-[#f0f0f0] py-28">
        <DepthRuler className="absolute right-10 top-28 bottom-28 hidden lg:block" />
        <div className="mx-auto grid max-w-[1120px] grid-cols-[340px_1fr] px-10">
          <div className="flex min-h-[330px] items-center bg-oil-red px-14 py-12 text-white">
            <div>
              <p className="text-base font-medium">项目组织</p>
              <h2 className="mt-4 text-[36px] font-bold leading-[1.35]">建设单位与研发支持单位</h2>
            </div>
          </div>
          <div className="relative min-h-[330px] overflow-hidden">
            <img src="/oil-assets/hero-platform.jpg" alt="海上油气作业平台" className="absolute inset-0 h-full w-full object-cover" />
            <div className="absolute inset-0 bg-black/60" />
            <div className="relative z-10 flex min-h-[330px] items-center px-14 py-12">
              <p className="max-w-[650px] text-lg font-medium leading-9 text-white">
                本平台由中国海油作为项目甲方组织建设，成都理工大学作为项目乙方承担平台研发与技术支持工作，双方围绕油气数据治理、智能标注与模型应用开展项目协作。
              </p>
            </div>
          </div>
        </div>
      </section>

      <section className="bg-white py-16">
        <div className="mx-auto grid max-w-[1120px] grid-cols-2 items-center gap-12 px-10">
          <div className="flex min-h-[170px] flex-col items-center justify-center border-r border-[#e1e1e1] px-8 text-center">
            <p className="mb-7 text-base font-bold text-oil-red">项目甲方 / 建设单位</p>
            <img src="/oil-assets/cnooc-full-logo.png" alt="中国海油" className="h-[92px] w-full max-w-[430px] object-contain" />
          </div>
          <div className="flex min-h-[170px] flex-col items-center justify-center px-8 text-center">
            <p className="mb-7 text-base font-bold text-oil-ink">项目乙方 / 研发与技术支持单位</p>
            <img src="/oil-assets/cdut-logo.jpg" alt="成都理工大学" className="h-[92px] w-full max-w-[430px] object-contain" />
          </div>
        </div>
      </section>

      <section className="relative bg-[#f0f0f0] py-24">
        <DepthRuler className="absolute left-10 top-24 bottom-24 hidden lg:block" />
        <div className="mx-auto max-w-[1120px] px-10">
          <h2 className="mb-12 text-[42px] font-bold text-black">应用场景</h2>
          <div className="grid grid-cols-3 gap-7">
            {scenarios.map((scenario) => (
              <article key={scenario.title} className="relative min-h-[400px] overflow-hidden">
                <img src={scenario.image} alt="" aria-hidden="true" className="absolute inset-0 h-full w-full object-cover" />
                <div className="absolute inset-0 bg-black/60" />
                <div className="relative z-10 flex min-h-[400px] items-end px-8 py-12 text-white">
                  <div>
                    <h3 className="text-2xl font-bold leading-[1.4]">{scenario.title}</h3>
                    <p className="mt-5 text-base leading-8 text-white/90">{scenario.description}</p>
                  </div>
                </div>
              </article>
            ))}
          </div>
        </div>
      </section>

      <section className="border-b-[5px] border-oil-gold bg-oil-red py-11 text-white">
        <div className="mx-auto flex max-w-[1120px] items-center justify-between gap-10 px-10">
          <h2 className="max-w-[760px] text-[30px] font-bold leading-[1.4]">让专业数据更规范，让模型作业更高效</h2>
          <p className="border border-white px-8 py-3 text-base font-semibold">油气智能作业平台</p>
        </div>
      </section>

      <footer className="bg-oil-deep py-20 text-white">
        <div className="mx-auto grid max-w-[1120px] grid-cols-[1.5fr_1fr_1fr] gap-16 px-10">
          <div>
            <img src="/oil-assets/nav-logo.png" alt="中国海油" className="h-14 w-auto object-contain" />
            <p className="mt-8 max-w-[430px] text-lg font-bold leading-8">中国海油油气数据智能标注与模型作业平台</p>
          </div>
          <div>
            <h3 className="text-base font-bold">项目甲方</h3>
            <p className="mt-5 text-sm leading-7 text-white/75">中国海油</p>
            <p className="text-sm leading-7 text-white/75">项目建设单位</p>
          </div>
          <div>
            <h3 className="text-base font-bold">项目乙方</h3>
            <p className="mt-5 text-sm leading-7 text-white/75">成都理工大学</p>
            <p className="text-sm leading-7 text-white/75">研发与技术支持单位</p>
          </div>
        </div>
      </footer>

      <div className="bg-[#003399] py-8 text-blue-200">
        <div className="mx-auto max-w-[1120px] px-10 text-sm">中国海油油气数据智能标注与模型作业平台</div>
      </div>
    </div>
  );
};

export default Home;
