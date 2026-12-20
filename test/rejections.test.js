import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localRejection } from '../src/rejections.js';

const store = {
  catalogue: { items: [{ no: 1, item: { id: 'i1', nameEn: 'Khalia Classic', nameAr: 'خلية كلاسيك' } }] },
  branches: [{ id: 'b1', nameEn: 'Sabah Al Ahmed', nameAr: 'صباح الأحمد' }, { id: 'b2', nameEn: 'Al Jahra', nameAr: '???????' }],
  zones: [{ id: 'z1', nameEn: 'Salmiya', nameAr: 'السالمية' }],
};

test('an English customer keeps the website text as it is', () => {
  assert.equal(localRejection('Khalia Classic is sold out at our Sabah Al Ahmed branch right now', 'en', store), 'Khalia Classic is sold out at our Sabah Al Ahmed branch right now');
});

test('an Arabic customer gets each known website refusal in Arabic, with Arabic names', () => {
  const ar = (message) => localRejection(message, 'ar', store);
  assert.equal(ar('Khalia Classic is sold out at our Sabah Al Ahmed branch right now'), 'خلية كلاسيك خلص في فرع صباح الأحمد الحين. احذفه من الطلب أو اختر شي ثاني.');
  assert.equal(ar('Khalia Classic is currently unavailable'), 'خلية كلاسيك مو متوفر الحين. احذفه من الطلب أو اختر شي ثاني.');
  assert.equal(ar('The restaurant is currently closed for orders'), 'المطعم ما يستقبل طلبات الحين.');
  assert.equal(ar('Our Sabah Al Ahmed branch is closed right now. It opens at 4:00 PM (another day).'), 'فرع صباح الأحمد مسكّر الحين. يفتح الساعة 4:00 PM (يوم ثاني).');
  assert.equal(ar('Our Sabah Al Ahmed branch is closed right now.'), 'فرع صباح الأحمد مسكّر الحين.');
  assert.equal(ar('Our Sabah Al Ahmed branch, which delivers to Salmiya, is closed right now. It opens at 11:00 AM.'), 'فرع صباح الأحمد اللي يوصّل السالمية مسكّر الحين. يفتح الساعة 11:00 AM.');
  assert.equal(ar('Delivery to Salmiya is not available right now'), 'التوصيل إلى السالمية مو متوفر الحين.');
  assert.equal(ar('Sorry, we do not deliver to Mars yet'), 'للأسف ما نوصّل إلى Mars حالياً.');
  assert.match(ar('Minimum order value is KWD 5.000'), /^أقل قيمة للطلب 5\.000/);
  assert.equal(ar('Please choose the branch you will pick up from'), 'اختر الفرع اللي بتستلم منه من فضلك.');
});

test('a branch saved as "???" and an unknown dish fall back to the English name, never to "???"', () => {
  assert.equal(localRejection('Shawarma is sold out at our Al Jahra branch right now', 'ar', store), 'Shawarma خلص في فرع Al Jahra الحين. احذفه من الطلب أو اختر شي ثاني.');
});

test('a refusal not known here still reaches an Arabic customer in Arabic', () => {
  assert.equal(localRejection('Some new website rule', 'ar', store), 'ما قدرنا نسجل هذا الطلب، وما انخصم شي. عدّل الطلب وجرّب مرة ثانية.');
});
