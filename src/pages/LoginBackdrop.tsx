import { memo } from 'react';
import { YuondMark } from '@/components/YuondMark';
import coast from '@/assets/yuond-coast.webp';
import './login-backdrop.css';

export const LoginBackdrop = memo(function LoginBackdrop() {
  return (
    <>
      <div className="ym-cover" aria-hidden="true">
        <img className="ym-sky" src={coast} alt="" width="1672" height="941" fetchPriority="high" />
      </div>
      <div className="ym-brand" translate="no">
        <YuondMark size={36} />
        Yuond Mail
      </div>
    </>
  );
});
